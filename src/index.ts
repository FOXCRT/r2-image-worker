import { Hono } from 'hono/quick'
import { cors } from 'hono/cors'  
import { cache } from 'hono/cache'
import { sha256 } from 'hono/utils/crypto'
import { basicAuth } from 'hono/basic-auth'

type Bindings = {
  BUCKET: R2Bucket
  USER: string
  PASS: string
  ALLOWED_ORIGINS?: string  // 環境変数で制御可能
}

const app = new Hono<{ Bindings: Bindings }>()

// 1. CORSミドルウェアを最初に適用（重要）
app.use('*', cors({
  origin: (origin, c) => {
    // 環境変数でオリジンを制御
    const allowedOrigins = c.env.ALLOWED_ORIGINS?.split(',') || ['*']
    if (allowedOrigins.includes('*')) return '*'
    if (allowedOrigins.includes(origin)) return origin
    return allowedOrigins[0] // デフォルトは最初のオリジン
  },
  allowMethods: ['GET', 'HEAD', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Range', 'If-None-Match'],
  exposeHeaders: [
    'Content-Length',
    'Content-Type', 
    'Content-Disposition',
    'Content-Range',
    'ETag',
    'Last-Modified',
    'Accept-Ranges'
  ],
  credentials: false,
  maxAge: 86400
}))

// 2. キャッシュミドルウェア（GETリクエストのみ）
//
// 短めの TTL (5分) にしている理由:
//   PUT /upload で書き込み直後の R2 オブジェクトが完全に整う前に、別の GET が
//   来て空 body や 404 が Cache API にキャッシュされる race condition が起こ
//   り得る。長い TTL ('public, max-age=3600' など) では、そのまま長時間
//   空/古いレスポンスが固定化される。書き換え頻度が低い静止画用途では、
//   TTL を短縮しても origin (R2) 負荷影響は無視できる。
app.get('*', cache({
  cacheName: 'r2-image-cache',
  cacheControl: 'public, max-age=300',
  wait: true,
  // CORSヘッダーも含めてキャッシュされるように
  vary: ['Origin', 'Access-Control-Request-Headers']
}))

app.put('/upload', 
  basicAuth({
    verifyUser: (username, password, c) => {
      return username === c.env.USER && password === c.env.PASS
    }
  }),
  async (c) => {
    try {
      const data = await c.req.parseBody<{
        image: File
        width?: string
        height?: string
        timestamp?: string
        sha256?: string
      }>()
      
      const file = data.image
      if (!file || !(file instanceof File)) {
        return c.json({ error: 'No image file provided' }, 400)
      }
      
      const type = file.type || 'application/octet-stream'
      const useTimestamp = data.timestamp === 'true'
      const useSha256 = data.sha256 === 'true'
      
      const nameParts = file.name.split('.')
      const extension = nameParts.pop() || 'png'
      const basename = nameParts.join('.')
      
      let key = file.name
      
      if (useSha256 || useTimestamp) {
        const parts = []
        parts.push(basename)
        
        if (useSha256) {
          const hash = (await sha256(file)).substring(0, 8)
          parts.push(hash)
        }
        
        if (useTimestamp) {
          const timestamp = Date.now()
          const random = Math.random().toString(36).substring(2, 8)
          parts.push(`${timestamp}_${random}`)
        }
        
        key = `${parts.join('_')}.${extension}`
      }
      
      if (data.width && data.height) {
        const keyParts = key.split('.')
        const ext = keyParts.pop()
        const base = keyParts.join('.')
        key = `${base}_${data.width}x${data.height}.${ext}`
      }
      
      await c.env.BUCKET.put(key, file, {
        httpMetadata: {
          contentType: type,
          cacheControl: 'public, max-age=86400'
        }
      })

      // 同一キーへの上書きアップロード時、Hono cache middleware が保持していた
      // 旧レスポンス (前バージョンの画像 or アップロード中の空レスポンス) を
      // 明示的に無効化する。これをしないと、s-maxage=300 で Cloudflare CDN が
      // 復旧しても worker 内部 Cache API が古い body を返し続ける窓ができる。
      //
      // 注: Hono の cache middleware は `caches.open(cacheName)` で取得した
      // named cache を使うので、`caches.default` を delete しても消えない。
      // 上の `app.get('*', cache({ cacheName: 'r2-image-cache', ... }))` と
      // 同じ名前を `caches.open()` で開いて delete する必要がある。
      // ベストエフォート: cache 操作の失敗で upload 自体は失敗扱いにしない。
      try {
        const cacheUrl = new URL(c.req.url)
        cacheUrl.pathname = `/${key}`
        cacheUrl.search = ''
        const cacheKey = cacheUrl.toString()
        const namedCache = await caches.open('r2-image-cache')
        await namedCache.delete(cacheKey)
      } catch (cacheError) {
        console.warn('Cache invalidation skipped:', cacheError)
      }

      // 互換性のためテキストで返す
      return c.text(key)
      
    } catch (error) {
      console.error('Upload error:', error)
      return c.json({ 
        error: 'Upload failed', 
        details: error instanceof Error ? error.message : 'Unknown error'
      }, 500)
    }
  }
)

// ヘルスチェック
app.get('/health', (c) => {
  return c.json({ 
    status: 'ok',
    user_configured: !!c.env.USER,
    pass_configured: !!c.env.PASS,
    bucket_configured: !!c.env.BUCKET
  })
})


// 画像配信エンドポイント（GET/HEAD対応）
app.on(['GET', 'HEAD'], '/:key{.+}', async (c) => {
  const key = c.req.param('key')
  const method = c.req.method
  
  try {
    // HEADリクエストの場合はメタデータのみ
    if (method === 'HEAD') {
      const object = await c.env.BUCKET.head(key)
      
      if (!object) {
        return c.notFound()
      }
      
      // ETagベースのキャッシュ制御
      const etag = object.httpEtag || object.etag
      const ifNoneMatch = c.req.header('If-None-Match')
      
      if (ifNoneMatch && ifNoneMatch === etag) {
        return c.body(null, 304)
      }
      
      c.header('Content-Type', object.httpMetadata?.contentType || getContentType(key))
      c.header('Content-Length', object.size.toString())
      c.header('Accept-Ranges', 'bytes')
      c.header('ETag', etag)
      c.header('Last-Modified', object.uploaded.toUTCString())
      c.header('Cache-Control', getCacheControl(key))
      
      return c.body(null)
    }
    
    // GETリクエストの処理
    const url = new URL(c.req.url)
    const forceDownload = url.searchParams.get('download') === 'true'
    
    // Rangeヘッダーの処理（部分ダウンロード対応）
    const range = c.req.header('Range')
    let object: R2Object | R2ObjectBody
    let status = 200
    let contentRange: string | undefined
    
    if (range) {
      // Range対応
      const matches = range.match(/bytes=(\d+)-(\d*)/)
      if (matches) {
        const start = parseInt(matches[1], 10)
        const end = matches[2] ? parseInt(matches[2], 10) : undefined
        
        object = await c.env.BUCKET.get(key, {
          range: { offset: start, length: end ? end - start + 1 : undefined }
        })
        
        if (object) {
          status = 206 // Partial Content
          const totalSize = 'size' in object ? object.size : 0
          contentRange = `bytes ${start}-${end || totalSize - 1}/${totalSize}`
        }
      } else {
        object = await c.env.BUCKET.get(key)
      }
    } else {
      // 通常のGETリクエスト
      object = await c.env.BUCKET.get(key)
    }
    
    if (!object) {
      return c.notFound()
    }
    
    // ETagベースのキャッシュ制御
    const etag = object.httpEtag || object.etag
    const ifNoneMatch = c.req.header('If-None-Match')
    
    if (ifNoneMatch && ifNoneMatch === etag) {
      return c.body(null, 304)
    }
    
    // レスポンスボディの取得
    const body = 'body' in object ? object.body : null
    if (!body) {
      return c.notFound()
    }
    
    // Content-Dispositionの設定
    const isScreenshot = key.includes('screenshot_')
    const isMobile = /iPhone|iPad|iPod|Android/i.test(c.req.header('User-Agent') || '')
    
    let contentDisposition = 'inline'
    if (forceDownload) {
      contentDisposition = 'attachment'
    } else if (isScreenshot && isMobile) {
      // モバイルでスクリーンショットは自動的にダウンロード
      contentDisposition = 'attachment'
    }
    
    const filename = key.split('/').pop() || 'download'
    const encodedFilename = encodeURIComponent(filename)
    
    // レスポンスヘッダーの設定
    c.header('Content-Type', object.httpMetadata?.contentType || getContentType(key))
    c.header('Content-Disposition', `${contentDisposition}; filename="${filename}"; filename*=UTF-8''${encodedFilename}`)
    c.header('Cache-Control', getCacheControl(key))
    c.header('ETag', etag)
    c.header('Last-Modified', object.uploaded.toUTCString())
    c.header('Accept-Ranges', 'bytes')
    c.header('X-Content-Type-Options', 'nosniff')
    
    if (contentRange) {
      c.header('Content-Range', contentRange)
    }
    
    // ArrayBufferに変換して返す
    const data = await streamToArrayBuffer(body)
    return c.body(data, status)
    
  } catch (error) {
    console.error('Error serving file:', error)
    return c.json({ error: 'Internal Server Error' }, 500)
  }
})

// 404ハンドラー
app.notFound((c) => {
  return c.json({ error: 'Not Found' }, 404)
})

// エラーハンドラー
app.onError((err, c) => {
  console.error('Worker error:', err)
  return c.json({ error: 'Internal Server Error' }, 500)
})

// ヘルパー関数
function getContentType(key: string): string {
  const ext = key.split('.').pop()?.toLowerCase()
  const mimeTypes: Record<string, string> = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'svg': 'image/svg+xml',
    'ico': 'image/x-icon',
    'bmp': 'image/bmp',
    'tiff': 'image/tiff',
    'pdf': 'application/pdf'
  }
  return mimeTypes[ext || ''] || 'application/octet-stream'
}

function getCacheControl(key: string): string {
  // スクリーンショットは短めのキャッシュ
  if (key.includes('screenshot_')) {
    return 'public, max-age=3600' // 1時間
  }
  // ロゴなどの静的画像。
  // 過去 'public, max-age=31536000, immutable' で運用していたが、書き込み中の
  // 空レスポンスや古いレスポンスが Cloudflare CDN に 1年 immutable で固定化
  // される事故があり得るため短縮。
  //   - max-age=86400 (ブラウザ 1日) … 通常はブラウザキャッシュで十分
  //   - s-maxage=300 (CDN 5分) … 万一空がキャッシュされても 5 分で復旧
  //   - immutable は外す (アップロード後の差し替えを許可)
  return 'public, max-age=86400, s-maxage=300'
}

async function streamToArrayBuffer(stream: ReadableStream): Promise<ArrayBuffer> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) chunks.push(value)
  }
  
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0)
  const result = new Uint8Array(totalLength)
  let offset = 0
  
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  
  return result.buffer
}

export default app
