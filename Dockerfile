FROM python:3.12-slim

WORKDIR /app

COPY serve.py index.html ./
COPY css ./css
COPY js ./js
COPY Assets ./Assets

# внутри контейнера сервер обязан слушать 0.0.0.0; база данных — в томе /data
ENV HOST=0.0.0.0 PORT=8000 DATA_DIR=/data

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD python -c "import urllib.request,sys; r=urllib.request.urlopen('http://127.0.0.1:8000/'); sys.exit(0 if r.status==200 else 1)"

CMD ["python", "serve.py"]