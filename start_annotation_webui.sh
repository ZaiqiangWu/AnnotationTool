#!/usr/bin/env bash
cd -- "$(dirname -- "$0")" || exit
exec python -B AnnotaionTool/tools/serve.py --https "$@"
