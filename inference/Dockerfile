FROM python:3.12-slim

WORKDIR /app

# System deps for OpenCV and ffmpeg evidence clip encoding
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt

COPY . .

ARG INFERENCE_PORT=8000
ENV INFERENCE_PORT=${INFERENCE_PORT} \
    TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD=1 \
    WEIGHTS_DIR=/app/weights \
    MEDIA_DIR=/data/media

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=8s --retries=3 --start-period=120s \
  CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('INFERENCE_PORT', '8000') + '/health', timeout=5)"

CMD ["python", "main.py"]
