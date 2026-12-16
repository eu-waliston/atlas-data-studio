import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client
} from '@aws-sdk/client-s3';
import { config } from './config.js';

export const objectStore = new S3Client({
  endpoint: config.s3Endpoint,
  region: config.s3Region,
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3AccessKey, secretAccessKey: config.s3SecretKey }
});

let bucketReady: Promise<void> | null = null;

export function ensureObjectBucket(): Promise<void> {
  if (!bucketReady) {
    bucketReady = (async () => {
      try {
        await objectStore.send(new HeadBucketCommand({ Bucket: config.s3Bucket }));
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status !== 404 && name !== 'NotFound' && name !== 'NoSuchBucket') throw error;
        try {
          await objectStore.send(new CreateBucketCommand({ Bucket: config.s3Bucket }));
        } catch (createError) {
          const createName = createError instanceof Error ? createError.name : '';
          if (createName !== 'BucketAlreadyOwnedByYou' && createName !== 'BucketAlreadyExists') throw createError;
        }
      }
    })().catch((error) => {
      bucketReady = null;
      throw error;
    });
  }
  return bucketReady;
}

export async function uploadObjectFromFile(filePath: string, key: string, contentType: string) {
  await ensureObjectBucket();
  const fileInfo = await stat(filePath);
  await objectStore.send(new PutObjectCommand({
    Bucket: config.s3Bucket, Key: key, Body: createReadStream(filePath),
    ContentLength: fileInfo.size, ContentType: contentType
  }));
  return { key, size: fileInfo.size };
}

export async function downloadObjectToFile(key: string, filePath: string) {
  await ensureObjectBucket();
  const separator = filePath.lastIndexOf('/');
  if (separator > 0) await mkdir(filePath.slice(0, separator), { recursive: true });
  const response = await objectStore.send(new GetObjectCommand({ Bucket: config.s3Bucket, Key: key }));
  if (!response.Body) throw new Error('O objeto solicitado não possui conteúdo.');
  await pipeline(response.Body as Readable, createWriteStream(filePath));
  return filePath;
}

export async function deleteObject(key: string) {
  await ensureObjectBucket();
  await objectStore.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: key }));
}

export async function streamObject(key: string) {
  await ensureObjectBucket();
  const response = await objectStore.send(new GetObjectCommand({ Bucket: config.s3Bucket, Key: key }));
  if (!response.Body) throw new Error('O objeto solicitado não possui conteúdo.');
  return response.Body as Readable;
}
