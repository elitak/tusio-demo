# tusio-demo

A web application that accepts resumable file uploads using the [tus.io](https://tus.io) protocol, stores them in [MinIO](https://min.io) (S3-compatible object storage), and presents a QR code + short URL once the upload is complete.

## Features

- **Resumable uploads** via the tus protocol (pause, resume, retry on failure)
- **MinIO / S3 storage** — files are stored via S3 multipart upload
- **Short URLs** — each completed upload gets a unique base-52 short URL  
  e.g. `https://tus.example.com/a`, `…/b`, …, `…/Z`, `…/aa`
- **QR code** — displayed after upload so mobile devices can scan and download

## Quick start (Docker Compose)

```bash
cp .env.example .env
# Edit PUBLIC_HOST in .env to match your deployment URL
docker compose up
```

Then open [http://localhost:3000](http://localhost:3000).

The MinIO admin console is available at [http://localhost:9001](http://localhost:9001)  
(default credentials: `minioadmin` / `minioadmin`).

## Running locally (without Docker)

### Prerequisites
- Node.js ≥ 18
- A running MinIO (or any S3-compatible) instance

```bash
cp .env.example .env
# Edit .env with your MinIO connection details
npm install
npm start
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `PUBLIC_HOST` | `http://localhost:3000` | Public-facing base URL for short links & QR codes |
| `MINIO_ENDPOINT` | `localhost` | MinIO/S3 hostname |
| `MINIO_PORT` | `9000` | MinIO/S3 port |
| `MINIO_USE_SSL` | `false` | Use HTTPS for MinIO |
| `MINIO_ACCESS_KEY` | `minioadmin` | S3 access key |
| `MINIO_SECRET_KEY` | `minioadmin` | S3 secret key |
| `MINIO_BUCKET` | `uploads` | S3 bucket name |
| `MINIO_REGION` | `us-east-1` | S3 region |
| `DATA_DIR` | `./data` | Directory for counter and URL mapping persistence |

## How it works

1. The browser uploads a file using **tus-js-client** to the `/files` endpoint.
2. The server handles uploads with **tus-node-server** using an **S3Store** backed by MinIO.
3. When the upload completes the server assigns the next base-52 short ID (counter starting from 1: `a`, `b`, …, `Z`, `aa`, …).
4. The client fetches `/api/info?uploadUrl=…` to receive the short URL and QR code.
5. Visiting `/<shortId>` redirects to a presigned MinIO download URL (7-day expiry).

## Short URL format

The base-52 alphabet is `abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`.  
Bijective base-52 encoding ensures no leading zeros: the first upload is `a`, the 52nd is `Z`, the 53rd is `aa`, etc.
