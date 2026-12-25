#!/usr/bin/env sh
set -eu

SRC_DIR="${SRC_DIR:-/app}"
WORK_DIR="${WORK_DIR:-/tmp/src}"
OUT_DIR="${OUT_DIR:-/out}"

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR" "$OUT_DIR"

cp -r "$SRC_DIR/." "$WORK_DIR/"
cd "$WORK_DIR"

if [ ! -f package-lock.json ]; then
	npm install --package-lock-only --no-audit --no-fund
fi

npm ci --no-audit --no-fund
npm run build

rm -rf "$OUT_DIR"/*
cp -r dist/. "$OUT_DIR/"
