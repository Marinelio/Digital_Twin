# Dockerfile for Virtual Python Sensors & Dummy AI Camera
FROM python:3.11-slim

# Prevent Python from writing .pyc files and buffer stdout/stderr
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /app

# Install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application scripts
COPY . .

# Default entrypoint (can be overridden by docker-compose)
CMD ["python", "climate.py"]
