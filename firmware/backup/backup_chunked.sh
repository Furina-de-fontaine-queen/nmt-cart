#!/bin/bash
# Chunked, retried flash backup: esptool read-flash in 64KB chunks.
set -u
cd /mnt/d/MAEG2050/project || exit 1
ESPTOOL=.venv/bin/esptool
PORT=/dev/ttyUSB0
BAUD=115200
OUT=firmware/backup/mecanum_original_4MB.bin
TMP=firmware/backup/chunks
CHUNK=65536
TOTAL=$((0x400000))
mkdir -p "$TMP"
: > "$OUT"

off=0
while [ $off -lt $TOTAL ]; do
  hexoff=$(printf '0x%x' $off)
  hexsize=$(printf '0x%x' $CHUNK)
  cf="$TMP/chunk_$(printf '%06x' $off).bin"
  ok=0
  for attempt in 1 2 3 4 5 6; do
    rm -f "$cf"
    $ESPTOOL --port $PORT --baud $BAUD read-flash $hexoff $hexsize "$cf" >/tmp/esptool_chunk.log 2>&1
    if [ -f "$cf" ]; then
      sz=$(stat -c %s "$cf")
      if [ "$sz" -eq "$CHUNK" ]; then ok=1; break; fi
    fi
    echo "retry $off attempt $attempt failed" >&2
    sleep 0.5
  done
  if [ $ok -ne 1 ]; then
    echo "FATAL: chunk at $hexoff failed after 6 attempts" >&2
    exit 2
  fi
  cat "$cf" >> "$OUT"
  off=$((off + CHUNK))
  echo "progress: $off / $TOTAL bytes" >&2
done
ls -l "$OUT"
md5sum "$OUT"
