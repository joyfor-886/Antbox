/**
 * 过期成品句柄的取图重试：第一次读取失败（404/解码失败）才重建一次，
 * 成功后只用**新 URL** 再读一次，绝不拿旧 URL 反复撞墙。
 *
 * 纯逻辑放在这里，PrintPage 只负责把 pool.acquire / ws.rebuildPages 接进来，
 * 这样「重建后是否真的换 URL」能在 node:test 里直接验。
 */
export async function loadWithOneRebuild<T>(input: {
  initialUrl: string
  load: (url: string) => Promise<T>
  rebuild: () => Promise<string | null>
  onRebuilt?: (freshUrl: string) => void
}): Promise<T> {
  try {
    return await input.load(input.initialUrl)
  } catch (first) {
    const freshUrl = await input.rebuild()
    if (!freshUrl) throw first
    input.onRebuilt?.(freshUrl)
    return input.load(freshUrl)
  }
}
