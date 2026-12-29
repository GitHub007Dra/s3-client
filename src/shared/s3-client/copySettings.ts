import type { HeadObjectCommandOutput } from '@aws-sdk/client-s3';

// S3 不会自动继承这些复制选项。未指定 KMS 时保留目的桶的默认加密策略。
export function copySettings(info: HeadObjectCommandOutput) {
  const { StorageClass, WebsiteRedirectLocation, ServerSideEncryption, SSEKMSKeyId, BucketKeyEnabled } = info;
  const common = { StorageClass, WebsiteRedirectLocation };
  if (ServerSideEncryption !== 'aws:kms' && ServerSideEncryption !== 'aws:kms:dsse') return common;
  if (!SSEKMSKeyId) throw new Error('无法确认源对象使用的 KMS 密钥，已停止复制');
  return { ...common, ServerSideEncryption, SSEKMSKeyId, BucketKeyEnabled };
}
