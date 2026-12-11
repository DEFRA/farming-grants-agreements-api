import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  S3Client
} from '@aws-sdk/client-s3'
import { getPdfStream, headBucket, headObject } from './s3-client.js'
import { statusCodes } from '#~/api/common/constants/status-codes.js'

vi.mock('@aws-sdk/client-s3', () => {
  const S3Client = vi.fn()
  S3Client.prototype.send = vi.fn()
  return {
    S3Client,
    GetObjectCommand: vi.fn(),
    HeadBucketCommand: vi.fn(),
    HeadObjectCommand: vi.fn()
  }
})

describe('s3-client helper', () => {
  const bucket = 'test-bucket'
  const key = 'test-key'
  let s3ClientInstance

  beforeEach(() => {
    vi.clearAllMocks()
    s3ClientInstance = S3Client.prototype
  })

  describe('headObject and headBucket', () => {
    it('sends HeadObject with the abort signal and passes S3 errors through', async () => {
      const error = new Error('NotFound')
      error.name = 'NotFound'
      error.$metadata = { httpStatusCode: statusCodes.notFound }
      s3ClientInstance.send.mockRejectedValueOnce(error)
      const abortSignal = new AbortController().signal

      await expect(headObject({ bucket, key }, { abortSignal })).rejects.toBe(
        error
      )
      expect(HeadObjectCommand).toHaveBeenCalledWith({
        Bucket: bucket,
        Key: key
      })
      expect(s3ClientInstance.send).toHaveBeenCalledWith(
        expect.any(HeadObjectCommand),
        { abortSignal }
      )
    })

    it('sends HeadBucket and returns the response', async () => {
      s3ClientInstance.send.mockResolvedValueOnce({ ok: true })

      await expect(headBucket({ bucket })).resolves.toEqual({ ok: true })
      expect(HeadBucketCommand).toHaveBeenCalledWith({ Bucket: bucket })
      expect(s3ClientInstance.send).toHaveBeenCalledWith(
        expect.any(HeadBucketCommand),
        {}
      )
    })
  })

  describe('getPdfStream', () => {
    it('should return the body stream when file exists', async () => {
      const mockStream = { pipe: vi.fn() }
      s3ClientInstance.send.mockResolvedValueOnce({ Body: mockStream })

      const result = await getPdfStream({ bucket, key })

      expect(result).toBe(mockStream)
      expect(GetObjectCommand).toHaveBeenCalledWith({
        Bucket: bucket,
        Key: key
      })
      expect(s3ClientInstance.send).toHaveBeenCalledWith(
        expect.any(GetObjectCommand)
      )
    })

    it('should return null when file does not exist (NoSuchKey)', async () => {
      const error = new Error('NoSuchKey')
      error.name = 'NoSuchKey'
      s3ClientInstance.send.mockRejectedValueOnce(error)

      const result = await getPdfStream({ bucket, key })

      expect(result).toBeNull()
    })

    it('should return null when file does not exist (404 status)', async () => {
      const error = new Error('NotFound')
      error.$metadata = { httpStatusCode: statusCodes.notFound }
      s3ClientInstance.send.mockRejectedValueOnce(error)

      const result = await getPdfStream({ bucket, key })

      expect(result).toBeNull()
    })

    it('should throw error for other failures', async () => {
      const error = new Error('S3 Error')
      s3ClientInstance.send.mockRejectedValueOnce(error)

      await expect(getPdfStream({ bucket, key })).rejects.toThrow('S3 Error')
    })
  })
})
