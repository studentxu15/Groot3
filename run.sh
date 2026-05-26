#!/bin/bash
cd "$(dirname "$0")"
pip install -q -r requirements.txt

# 打开 Edge 浏览器（Linux 版 Microsoft Edge）
(sleep 1.5 && microsoft-edge http://localhost:8765) &

python3 server.py
