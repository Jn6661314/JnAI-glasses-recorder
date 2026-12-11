#!/bin/sh
# 沙箱安装脚本：同时装 Node 与 Python 依赖
set -e
npm install --no-audit --no-fund
if command -v python3 >/dev/null 2>&1; then
  python3 -m pip install --quiet -r requirements.txt || \
  python3 -m pip install --quiet -i https://mirrors.aliyun.com/pypi/simple/ -r requirements.txt
elif command -v python >/dev/null 2>&1; then
  python -m pip install --quiet -r requirements.txt || \
  python -m pip install --quiet -i https://mirrors.aliyun.com/pypi/simple/ -r requirements.txt
fi
echo "setup done"
