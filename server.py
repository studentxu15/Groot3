#!/usr/bin/env python3
"""
Groot3 - BehaviorTree.CPP v4 Real-time Monitor
Web-based monitoring panel compatible with BT.CPP v4 Groot2Publisher.

Protocol (port default 1667, ZMQ REQ/REP):
  Request header : [protocol:u8=2][type:u8][unique_id:u32LE] = 6 bytes
  FULLTREE  'T'  : reply[1] = full XML tree (with _uid on every node)
  STATUS    'S'  : reply[1] = repeated [uid:u16LE][status:u8] per node
  BLACKBOARD'B'  : reply[1] = msgpack({subtree: {key: value, ...}, ...})
  RECORDING 'r'  : reply[1] = start timestamp (usec) or empty
  TRANSITIONS't' : reply[1] = repeated [timestamp_usec:6B][uid:u16LE][status:u8] = 9 bytes each
    status values: 0=IDLE, 1=RUNNING, 2=SUCCESS, 3=FAILURE, 4=SKIPPED
                   11=IDLE_FROM_RUNNING, 12=IDLE_FROM_SUCCESS, 13=IDLE_FROM_FAILURE
"""

import queue
import random
import re
import socket as _socket
import struct
import threading
import time
import xml.etree.ElementTree as ET

from flask import Flask, render_template, request, jsonify
from flask_socketio import SocketIO, emit
import msgpack
import zmq

# ---------------------------------------------------------------------------
app = Flask(__name__)
app.config['SECRET_KEY'] = 'groot3-secret'
socketio = SocketIO(app, cors_allowed_origins='*', async_mode='threading')

PROTOCOL_ID = 2

# ---------------------------------------------------------------------------
# Connection helpers

def normalize_host_port(host: str, port: int) -> tuple:
    host = (host or 'localhost').strip()
    host = re.sub(r'^[a-zA-Z][a-zA-Z0-9+\-.]*://', '', host)
    if ':' in host:
        parts = host.rsplit(':', 1)
        try:
            port = int(parts[1])
            host = parts[0]
        except ValueError:
            pass
    return (host or 'localhost'), port


def _precheck_tcp(host: str, port: int, timeout: float = 2.0):
    try:
        with _socket.create_connection((host, port), timeout=timeout):
            pass
        return None
    except _socket.timeout:
        return f'TCP 连接超时 ({host}:{port})，请确认机器人网络是否可达'
    except ConnectionRefusedError:
        return f'连接被拒绝 ({host}:{port})，BT 节点可能未启动或端口不对'
    except OSError as e:
        return f'网络错误 ({host}:{port})：{e.strerror or str(e)}'

# ---------------------------------------------------------------------------
# Protocol helpers

def _make_header(req_char: str) -> bytes:
    uid = random.randint(0, 0xFFFFFFFF)
    return struct.pack('<BBI', PROTOCOL_ID, ord(req_char), uid)


def _zmq_req(sock, req_char: str, extra: bytes = None):
    parts = [_make_header(req_char)]
    if extra is not None:
        parts.append(extra)
    sock.send_multipart(parts)
    return sock.recv_multipart()


def _parse_status_buffer(data: bytes) -> dict:
    """[uid:u16LE][status:u8] repeated → {uid: status_int}"""
    out = {}
    i = 0
    while i + 3 <= len(data):
        uid = struct.unpack_from('<H', data, i)[0]
        out[uid] = data[i + 2]
        i += 3
    return out


def _extract_subtree_names(xml_str: str) -> list:
    """Parse FULLTREE XML → list of subtree instance names for the 'B' request."""
    try:
        root = ET.fromstring(xml_str)
        names = []
        for bt in root.iter('BehaviorTree'):
            # _fullpath == instance_name in BT.CPP; fall back to ID attribute
            name = bt.get('_fullpath') or bt.get('ID') or ''
            if name and name not in names:
                names.append(name)
        return names
    except Exception:
        return []


def _parse_blackboard_msgpack(data: bytes) -> dict:
    """Decode msgpack blackboard dump → {subtree_name: {key: str_value, ...}, ...}"""
    try:
        obj = msgpack.unpackb(data, raw=False)
        result = {}
        if isinstance(obj, dict):
            for bb_name, entries in obj.items():
                if isinstance(entries, dict):
                    result[str(bb_name)] = {str(k): str(v) for k, v in entries.items()}
                else:
                    result[str(bb_name)] = {}
        return result
    except Exception:
        return {}


def _parse_transitions_buffer(data: bytes) -> list:
    """[timestamp_usec:6B LE][uid:u16LE][status:u8] × N  →  list of dicts"""
    transitions = []
    i = 0
    while i + 9 <= len(data):
        # 6-byte timestamp padded to 8 bytes for u64 unpack
        ts = struct.unpack_from('<Q', data[i:i + 6] + b'\x00\x00')[0]
        uid = struct.unpack_from('<H', data, i + 6)[0]
        status = data[i + 8]
        transitions.append({'ts': ts, 'uid': uid, 'status': status})
        i += 9
    return transitions

# ---------------------------------------------------------------------------
# Global state

_state_lock = threading.Lock()
_g = {
    'connected':     False,
    'reconnecting':  False,
    'host':          '',
    'port':          1667,
    'tree_xml':      None,
    'node_statuses': {},
    'blackboard':    {},   # {subtree_name: {key: value_str, ...}, ...}
    'recording':     False,
    'record_start':  None, # timestamp usec when recording started
}

_monitor_thread = None
_stop_event     = threading.Event()
_record_cmd_q   = queue.Queue(maxsize=2)   # (action_str) from API → monitor thread

# ---------------------------------------------------------------------------
# Background monitor thread — with auto-reconnect

def _make_zmq_socket(ctx, host: str, port: int):
    s = ctx.socket(zmq.REQ)
    s.setsockopt(zmq.RCVTIMEO, 2000)
    s.setsockopt(zmq.SNDTIMEO, 2000)
    s.setsockopt(zmq.LINGER, 0)
    s.connect(f'tcp://{host}:{port}')
    return s


def _monitor_loop(host: str, port: int):
    MAX_RETRIES    = 12
    RETRY_DELAY    = 2.0
    POLL_INTERVAL  = 0.05    # 20 Hz status
    BB_EVERY       = 40      # poll blackboard every 40 status cycles (~2 s)
    TRANS_EVERY    = 20      # poll transitions every 20 cycles (~1 s)

    ctx  = zmq.Context()
    sock = _make_zmq_socket(ctx, host, port)
    retry = 0

    try:
        while not _stop_event.is_set():
            # ── (re-)fetch tree XML ────────────────────────────────────
            try:
                parts = _zmq_req(sock, 'T')
                if len(parts) < 2:
                    raise RuntimeError('空的 FULLTREE 回复')
                xml_str = parts[1].decode('utf-8', errors='replace')
            except (zmq.ZMQError, RuntimeError) as e:
                retry += 1
                if retry > MAX_RETRIES:
                    socketio.emit('conn_error', {'msg': f'重连 {retry} 次后放弃: {e}'})
                    break
                socketio.emit('reconnecting', {'attempt': retry})
                with _state_lock:
                    _g['connected']    = False
                    _g['reconnecting'] = True
                sock.close()
                _stop_event.wait(RETRY_DELAY)
                sock = _make_zmq_socket(ctx, host, port)
                continue

            retry = 0
            with _state_lock:
                _g['tree_xml']     = xml_str
                _g['connected']    = True
                _g['reconnecting'] = False
            socketio.emit('tree_loaded', {'xml': xml_str})

            # Extract subtree names once per tree fetch for blackboard requests
            subtree_names = _extract_subtree_names(xml_str)

            # ── poll status at 20 Hz, blackboard/transitions occasionally ─
            prev_status = {}
            cycle = 0
            while not _stop_event.is_set():
                cycle += 1

                # ── STATUS (every cycle) — emit only changed nodes ─────
                try:
                    parts = _zmq_req(sock, 'S')
                    if len(parts) >= 2:
                        statuses = _parse_status_buffer(parts[1])
                        if statuses != prev_status:
                            diff = {str(k): v for k, v in statuses.items()
                                    if prev_status.get(k) != v}
                            prev_status = dict(statuses)
                            with _state_lock:
                                _g['node_statuses'] = statuses
                            if diff:
                                socketio.emit('status_update', diff)
                except zmq.ZMQError as e:
                    if _stop_event.is_set():
                        break
                    retry = 1
                    socketio.emit('reconnecting', {'attempt': retry})
                    with _state_lock:
                        _g['connected']    = False
                        _g['reconnecting'] = True
                    sock.close()
                    _stop_event.wait(RETRY_DELAY)
                    sock = _make_zmq_socket(ctx, host, port)
                    break

                # ── BLACKBOARD (every BB_EVERY cycles) ────────────────
                if cycle % BB_EVERY == 0 and subtree_names:
                    try:
                        payload = ';'.join(subtree_names).encode('utf-8')
                        bb_parts = _zmq_req(sock, 'B', payload)
                        if len(bb_parts) >= 2:
                            bb_data = _parse_blackboard_msgpack(bb_parts[1])
                            with _state_lock:
                                _g['blackboard'] = bb_data
                            socketio.emit('blackboard_update', bb_data)
                    except zmq.ZMQError:
                        pass  # non-fatal; retry next cycle

                # ── TRANSITIONS (every TRANS_EVERY cycles, only if recording) ─
                if cycle % TRANS_EVERY == 0:
                    with _state_lock:
                        is_recording = _g['recording']
                    if is_recording:
                        try:
                            tr_parts = _zmq_req(sock, 't')
                            if len(tr_parts) >= 2 and tr_parts[1]:
                                transitions = _parse_transitions_buffer(tr_parts[1])
                                if transitions:
                                    socketio.emit('transitions_update', transitions)
                        except zmq.ZMQError:
                            pass

                # ── RECORDING COMMANDS from API (via queue) ────────────
                try:
                    rec_action = _record_cmd_q.get_nowait()
                    try:
                        rec_parts = _zmq_req(sock, 'r', rec_action.encode())
                        with _state_lock:
                            _g['recording'] = (rec_action == 'start')
                            if rec_action == 'start' and len(rec_parts) >= 2:
                                try:
                                    _g['record_start'] = int(rec_parts[1].decode())
                                except Exception:
                                    _g['record_start'] = None
                        socketio.emit('recording_state', {
                            'recording': _g['recording'],
                            'start_ts':  _g.get('record_start'),
                        })
                    except zmq.ZMQError:
                        # 命令失败，回滚状态
                        with _state_lock:
                            _g['recording'] = (rec_action != 'start')
                        socketio.emit('recording_state', {'recording': _g['recording']})
                except queue.Empty:
                    pass

                _stop_event.wait(POLL_INTERVAL)

    except Exception as e:
        socketio.emit('conn_error', {'msg': str(e)})
    finally:
        with _state_lock:
            _g['connected']    = False
            _g['reconnecting'] = False
        sock.close()
        ctx.term()
        socketio.emit('disconnected', {})

# ---------------------------------------------------------------------------
# HTTP routes

@app.route('/')
def index():
    return render_template('index.html')


@app.route('/api/connect', methods=['POST'])
def api_connect():
    global _monitor_thread, _stop_event

    data = request.get_json() or {}
    host_raw = str(data.get('host', 'localhost')).strip()
    try:
        port_raw = int(data.get('port', 1667))
    except (ValueError, TypeError):
        return jsonify({'ok': False, 'error': '端口号无效'}), 400

    host, port = normalize_host_port(host_raw, port_raw)

    tcp_err = _precheck_tcp(host, port)
    if tcp_err:
        return jsonify({'ok': False, 'error': tcp_err})

    if _monitor_thread and _monitor_thread.is_alive():
        _stop_event.set()
        _monitor_thread.join(timeout=3)

    # 清空可能残留的录制命令
    while not _record_cmd_q.empty():
        try:
            _record_cmd_q.get_nowait()
        except queue.Empty:
            break

    _stop_event = threading.Event()
    with _state_lock:
        _g['host']          = host
        _g['port']          = port
        _g['node_statuses'] = {}
        _g['tree_xml']      = None
        _g['connected']     = False
        _g['reconnecting']  = False
        _g['blackboard']    = {}
        _g['recording']     = False
        _g['record_start']  = None

    _monitor_thread = threading.Thread(
        target=_monitor_loop, args=(host, port), daemon=True)
    _monitor_thread.start()
    return jsonify({'ok': True, 'host': host, 'port': port})


@app.route('/api/disconnect', methods=['POST'])
def api_disconnect():
    _stop_event.set()
    return jsonify({'ok': True})


@app.route('/api/state', methods=['GET'])
def api_state():
    with _state_lock:
        return jsonify({
            'connected':    _g['connected'],
            'reconnecting': _g['reconnecting'],
            'host':         _g['host'],
            'port':         _g['port'],
            'has_tree':     _g['tree_xml'] is not None,
            'recording':    _g['recording'],
        })


@app.route('/api/upload_xml', methods=['POST'])
def api_upload_xml():
    if 'file' not in request.files:
        return jsonify({'ok': False, 'error': 'No file provided'}), 400
    try:
        xml_str = request.files['file'].read().decode('utf-8')
        with _state_lock:
            _g['tree_xml'] = xml_str
        socketio.emit('tree_loaded', {'xml': xml_str})
        return jsonify({'ok': True})
    except Exception as e:
        return jsonify({'ok': False, 'error': str(e)}), 400


@app.route('/api/blackboard', methods=['GET'])
def api_blackboard():
    with _state_lock:
        return jsonify(_g['blackboard'])


@app.route('/api/recording', methods=['POST'])
def api_recording():
    """Toggle recording on/off. POST body: {"action": "start"|"stop"}"""
    data = request.get_json() or {}
    action = data.get('action', 'start')

    with _state_lock:
        connected = _g['connected']

    if not connected:
        return jsonify({'ok': False, 'error': '未连接'})

    try:
        _record_cmd_q.put_nowait(action)
    except queue.Full:
        return jsonify({'ok': False, 'error': '录制命令正在处理，请稍后重试'})

    return jsonify({'ok': True})

# ---------------------------------------------------------------------------
# WebSocket events

@socketio.on('connect')
def on_ws_connect():
    with _state_lock:
        if _g['tree_xml']:
            emit('tree_loaded', {'xml': _g['tree_xml']})
        if _g['node_statuses']:
            emit('status_update', {str(k): v for k, v in _g['node_statuses'].items()})
        if _g['blackboard']:
            emit('blackboard_update', _g['blackboard'])
        emit('connection_state', {
            'connected':    _g['connected'],
            'reconnecting': _g['reconnecting'],
        })
        emit('recording_state', {
            'recording': _g['recording'],
            'start_ts':  _g['record_start'],
        })


# ---------------------------------------------------------------------------
if __name__ == '__main__':
    print('Groot3 Monitor starting on http://0.0.0.0:8765')
    socketio.run(app, host='0.0.0.0', port=8765, debug=False, allow_unsafe_werkzeug=True)
