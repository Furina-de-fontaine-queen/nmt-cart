#!/bin/bash
# Resume chunked flash backup from a given offset (default 0x140000), robust retries.
set -u
cd /mnt/d/MAEG2050/project || exit 1
ESPTOOL=.venv/bin/esptool
PORT=/dev/ttyUSB0
BAUD=115200
OUT=firmware/backup/mecanum_original_4MB.bin
TMP=firmware/backup/chunks
CHUNK=65536
TOTAL=$((0x400000))
START=${1:-0x140000}
mkdir -p "$TMP"

off=$(printf '%d' "$START")
while [ $off -lt $TOTAL ]; do
  hexoff=$(printf '0x%x' $off)
  hexsize=$(printf '0x%x' $CHUNK)
  cf="$TMP/chunk_$(printf '%06x' $off).bin"
  ok=0
  attempt=0
  while [ $attempt -lt 12 ]; do
    attempt=$((attempt + 1))
    rm -f "$cf"
    $ESPTOOL --port $PORT --baud $BAUD read-flash $hexoff $hexsize "$cf" >/dev/null 2>&1
    if [ -f "$cf" ] && [ "$(stat -c %s "$cf")" -eq "$CHUNK" ]; then ok=1; break; fi
    echo "retry $hexoff attempt $attempt" >&2
    sleep 3
  done
  if [ $ok -ne 1 ]; then
    echo "FATAL: chunk at $hexoff failed after 12 attempts" >&2
    exit 2
  fi
  off=$((off + CHUNK))
  echo "progress: $off / $TOTAL" >&2
done

# assemble verified chunks in order
: > "$OUT"
i=0
while [ $i -lt $TOTAL ]; do
  cf="$TMP/chunk_$(printf '%06x' $i).bin"
  if [ ! -f "$cf" ] || [ "$(stat -c %s "$cf")" -ne "$CHUNK" ]; then
    echo "MISSING/partial chunk: $cf" >&2
    exit 3
  fi
  cat "$cf" >> "$OUT"
  i=$((i + CHUNK))
done
ls -l "$OUT"
md5sum "$OUT"
echo "BACKUP OK"
