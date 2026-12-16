FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
COPY engine.py ./engine.py
COPY engine_worker.py ./engine_worker.py
RUN mkdir -p /data/uploads /data/cache /tmp/atlas-duckdb
EXPOSE 8080
CMD ["python", "engine.py"]
