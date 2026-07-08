#!/usr/bin/env bash
# Generates a 2-minute test clip with a burned-in timecode (for eyeballing latency
# and A/V sync) into samples/test.mp4. The broadcaster re-encodes it to AV1 anyway,
# so plain fast x264 is fine here.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p samples

ffmpeg -y -loglevel warning -stats \
  -f lavfi -i "testsrc2=size=1280x720:rate=24" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -t 120 \
  -vf "drawtext=text='%{pts\:hms}':fontsize=72:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=12:x=(w-tw)/2:y=h-th-60" \
  -c:v libx264 -preset veryfast -crf 20 \
  -c:a aac -b:a 128k -shortest \
  samples/test.mp4

echo "wrote samples/test.mp4"
