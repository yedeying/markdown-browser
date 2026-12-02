/**
 * 运行时与第三方无类型模块声明（Bun / KaTeX auto-render / Vite ?url 资源）。
 */
declare namespace Bun {
  interface BunFile extends Blob {
    readonly size: number
    stream(): ReadableStream<Uint8Array<ArrayBuffer>>
    bytes(): Promise<Uint8Array<ArrayBuffer>>
  }

  interface Subprocess {
    readonly stdout: ReadableStream<Uint8Array>
    readonly stderr?: ReadableStream<Uint8Array> | null
    readonly exited: Promise<number>
    kill(signal?: number | NodeJS.Signals): void
  }

  interface Server {
    readonly port: number
    stop(closeActiveConnections?: boolean): void
    requestIP(req: Request): { address: string; family: string; port: number } | null
  }

  function file(path: string): BunFile
  function spawn(
    cmd: string[],
    options?: {
      stdout?: 'pipe' | 'ignore' | 'inherit'
      stderr?: 'pipe' | 'ignore' | 'inherit'
      stdin?: 'pipe' | 'ignore' | 'inherit'
    },
  ): Subprocess
  function serve(options: {
    port: number
    hostname?: string
    idleTimeout?: number
    fetch: (req: Request, server: Server) => Response | Promise<Response>
  }): Server
}

declare module 'katex/dist/contrib/auto-render' {
  interface KatexAutoRenderDelimiter {
    left: string
    right: string
    display: boolean
  }
  interface KatexAutoRenderOptions {
    delimiters?: KatexAutoRenderDelimiter[]
    throwOnError?: boolean
    trust?: boolean
  }
  export default function renderMathInElement(
    element: HTMLElement,
    options?: KatexAutoRenderOptions,
  ): void
}

declare module '*.css?url' {
  const src: string
  export default src
}
