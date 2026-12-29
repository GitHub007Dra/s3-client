export async function openDownload(id: string, action: 'open' | 'reveal') {
  try {
    await window.downloads.open(id, action);
  } catch (error) {
    const message = error instanceof Error
      ? error.message.replace(/^Error invoking remote method 'downloads:open': (?:Error: )?/, '')
      : '';
    throw new Error(message || '无法打开本地文件，请检查文件是否已移动或删除。');
  }
}

export function forgetDownloads(ids: string[]) {
  if (ids.length) void window.downloads.forget(ids).catch(() => console.warn('无法清理本地下载记录'));
}
