import type { ErrorPayload } from '#types/hmrPayload'

// injected by the hmr plugin when served
declare const __BASE__: string
declare const __HMR_CONFIG_NAME__: string

const hmrConfigName = __HMR_CONFIG_NAME__
const base = __BASE__ || '/'

export const cspNonce =
  'document' in globalThis
    ? document.querySelector<HTMLMetaElement>('meta[property=csp-nonce]')?.nonce
    : undefined

function createEl<T extends Element>(
  elem: T,
  attrs: Record<string, string | undefined>,
  children: (string | Node)[],
): T {
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) {
      elem.setAttribute(k, v)
    }
  }
  elem.append(...children)
  return elem
}

// Create an element with provided attributes and optional children
function h(
  e: string,
  attrs: Record<string, string | undefined> = {},
  ...children: (string | Node)[]
) {
  return createEl(document.createElement(e), attrs, children)
}

function svg(
  e: string,
  attrs: Record<string, string | undefined> = {},
  ...children: (string | Node)[]
) {
  return createEl(
    document.createElementNS('http://www.w3.org/2000/svg', e),
    attrs,
    children,
  )
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    try {
      document.body.appendChild(textarea)
      textarea.select()
      // oxlint-disable-next-line typescript/no-deprecated
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      textarea.remove()
    }
  }
}

// set :host styles to make playwright detect the element as visible
const templateStyle = /*css*/ `
:host {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 99999;
  --monospace: 'SFMono-Regular', Consolas,
  'Liberation Mono', Menlo, Courier, monospace;
  --red: #ff5555;
  --yellow: #e2aa53;
  --purple: #cfa4ff;
  --cyan: #2dd9da;
  --dim: #c9c9c9;

  --window-background: #181818;
  --window-color: #d8d8d8;
}

.backdrop {
  position: fixed;
  z-index: 99999;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  overflow-y: scroll;
  margin: 0;
  background: rgba(0, 0, 0, 0.66);
}

.window {
  font-family: var(--monospace);
  line-height: 1.5;
  max-width: 80vw;
  color: var(--window-color);
  box-sizing: border-box;
  margin: 30px auto;
  padding: 2.5vh 4vw;
  position: relative;
  background: var(--window-background);
  border-radius: 6px 6px 8px 8px;
  box-shadow: 0 19px 38px rgba(0,0,0,0.30), 0 15px 12px rgba(0,0,0,0.22);
  overflow: hidden;
  border-top: 8px solid var(--red);
  direction: ltr;
  text-align: left;
}

pre {
  font-family: var(--monospace);
  font-size: 16px;
  margin-top: 0;
  margin-bottom: 1em;
  overflow-x: scroll;
  scrollbar-width: none;
}

pre::-webkit-scrollbar {
  display: none;
}

pre.frame::-webkit-scrollbar {
  display: block;
  height: 5px;
}

pre.frame::-webkit-scrollbar-thumb {
  background: #999;
  border-radius: 5px;
}

pre.frame {
  scrollbar-width: thin;
}

.message {
  line-height: 1.3;
  font-weight: 400;
  white-space: pre-wrap;
}

.message-body {
  color: var(--red);
}

.plugin {
  color: var(--purple);
}

.file {
  color: var(--cyan);
  margin-bottom: 0;
  white-space: pre-wrap;
  word-break: break-all;
}

.frame {
  color: var(--yellow);
}

.stack {
  font-size: 13px;
  color: var(--dim);
}

.tip {
  font-size: 13px;
  color: #999;
  border-top: 1px dotted #999;
  padding-top: 13px;
  line-height: 1.8;
}

code {
  font-size: 13px;
  font-family: var(--monospace);
  color: var(--yellow);
}

.file-link {
  text-decoration: underline;
  cursor: pointer;
}

kbd {
  line-height: 1.5;
  font-family: ui-monospace, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  font-size: 0.75rem;
  font-weight: 700;
  background-color: rgb(38, 40, 44);
  color: rgb(166, 167, 171);
  padding: 0.15rem 0.3rem;
  border-radius: 0.25rem;
  border-width: 0.0625rem 0.0625rem 0.1875rem;
  border-style: solid;
  border-color: rgb(54, 57, 64);
  border-image: initial;
}

.copy-button {
  position: absolute;
  top: 2.5vh;
  right: 4vw;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 36px;
  height: 36px;
  padding: 0;
  background-color: #202127;
  border: 1px solid #3c3f44;
  border-radius: 4px;
  color: #98989f;
  opacity: 0;
  cursor: pointer;
  transition:
    border-color 0.25s,
    background-color 0.25s,
    color 0.25s,
    opacity 0.25s;
}

.window:hover .copy-button,
.copy-button:focus-visible,
.copy-button.copied {
  opacity: 1;
}

.copy-button:hover,
.copy-button.copied {
  color: var(--window-color);
  border-color: #515c67;
  background-color: #272930;
}

.copy-button svg {
  width: 18px;
  height: 18px;
}

.copy-button .copy-check {
  display: none;
}

.copy-button.copied {
  border-radius: 0 4px 4px 0;
}

.copy-button.copied .copy-check {
  display: block;
}

.copy-button.copied::before {
  position: absolute;
  top: -1px;
  right: calc(100% + 1px);
  display: flex;
  justify-content: center;
  align-items: center;
  box-sizing: border-box;
  border: 1px solid #515c67;
  border-right: 0;
  border-radius: 4px 0 0 4px;
  padding: 0 10px;
  height: 36px;
  font-size: 12px;
  font-weight: 500;
  color: var(--window-color);
  background-color: #272930;
  white-space: nowrap;
  content: 'Copied';
}
`
const ToastTemplateStyle = `
:host {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 99999;
  --monospace: 'SFMono-Regular', Consolas,
  'Liberation Mono', Menlo, Courier, monospace;
  --toast-red: #fc0606;
  --toast-yellow: #e2aa53;
  --toast-purple: #cfa4ff;
  --toast-cyan: #2dd9da;
  --toast-dim: #c9c9c9;

  --window-background: #181818;
  --window-color: #d8d8d8;
}
.runtime-toast {
  padding: 10px 20px;
  background: var(--toast-red);
  color: #fff;
  border-radius: 20px;
  cursor: pointer;
}
.error-info {
  font-family: var(--monospace);
  font-size: 14px;
  font-weight: 600;
  display: flex;
  align-items: center;
}
.close-icon {
  margin-left: 10px;
  display: inline-flex;
  width: 20px;
  height: 20px;
  justify-content: center;
  align-items: center;
  border-radius: 50%;
}
.close-icon:hover {
  background: rgba(255, 255, 255, 0.4);
}
`

// Error Template
const createTemplate = (runtimeErrors: boolean) =>
  h(
    'div',
    { class: 'backdrop', part: 'backdrop' },
    h(
      'div',
      { class: 'window', part: 'window' },
      h(
        'pre',
        { class: 'message', part: 'message' },
        h('span', { class: 'plugin', part: 'plugin' }),
        h('span', { class: 'message-body', part: 'message-body' }),
      ),
      h('pre', { class: 'file', part: 'file' }),
      h('pre', { class: 'frame', part: 'frame' }),
      h('pre', { class: 'stack', part: 'stack' }),
      h(
        'button',
        {
          class: 'copy-button',
          part: 'copy-button',
          type: 'button',
          'aria-label': 'Copy error',
          title: 'Copy error',
        },
        svg(
          'svg',
          {
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '2',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
          },
          svg('rect', {
            width: '8',
            height: '4',
            x: '8',
            y: '2',
            rx: '1',
            ry: '1',
          }),
          svg('path', {
            d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2',
          }),
          svg('path', {
            class: 'copy-check',
            d: 'm9 14 2 2 4-4',
          }),
        ),
      ),
      h(
        'div',
        { class: 'tip', part: 'tip' },
        'Click outside, press ',
        h('kbd', {}, 'Esc'),
        ' key, or fix the code to dismiss.',
        h('br'),
        'You can also disable this overlay by setting ',
        h('code', { part: 'config-option-name' }, 'server.errorOverlay'),
        ' to ',
        h('code', { part: 'config-option-value' }, 'false'),
        ' in ',
        h('code', { part: 'config-file-name' }, hmrConfigName),
        '.',
      ),
    ),
    h(
      'style',
      { nonce: cspNonce },
      runtimeErrors
        ? templateStyle.replace(
            'border-top: 8px solid var(--red);',
            'border-top: 8px solid var(--yellow);',
          )
        : templateStyle,
    ),
  )

// Runtime Errors Template
export const createRuntimeToastTemplate = (): HTMLElement =>
  h(
    'div',
    { class: 'runtime-toast', part: 'runtime-toast' },
    h(
      'div',
      { class: 'error-info', part: 'error-info' },
      h('span', { class: 'issue-text', part: 'issue-text' }),
      h('span', { class: 'close-icon', part: 'close-icon' }, '✕'),
    ),
    h('style', {}, ToastTemplateStyle),
  )

const fileRE = /(?:file:\/\/)?(?:[a-zA-Z]:\\|\/).*?:\d+:\d+/g
const codeframeRE = /^(?:>?\s*\d+\s+\|.*|\s+\|\s*\^.*)\r?\n/gm

// Allow `ErrorOverlay` to extend `HTMLElement` even in environments where
// `HTMLElement` was not originally defined.
// oxlint-disable-next-line typescript/no-useless-default-assignment
const { HTMLElement = class {} as typeof globalThis.HTMLElement } = globalThis
export class ErrorOverlay extends HTMLElement {
  root: ShadowRoot
  closeOnEsc: (e: KeyboardEvent) => void

  constructor(
    err: ErrorPayload['err'],
    options: boolean | { links?: boolean; runtimeError?: boolean } = true,
  ) {
    super()
    // boolean form is supported for backward compatibility
    const { links = true, runtimeError = false } =
      typeof options === 'boolean' ? { links: options } : options
    this.root = this.attachShadow({ mode: 'open' })
    this.root.appendChild(createTemplate(runtimeError))

    codeframeRE.lastIndex = 0
    const hasFrame = err.frame && codeframeRE.test(err.frame)
    const message = hasFrame
      ? err.message.replace(codeframeRE, '')
      : err.message
    if (err.plugin) {
      this.text('.plugin', `[plugin:${err.plugin}] `)
    }
    this.text('.message-body', message.trim())

    const [file] = (err.loc?.file || err.id || 'unknown file').split(`?`)
    if (err.loc) {
      this.text('.file', `${file}:${err.loc.line}:${err.loc.column}`, links)
    } else if (err.id) {
      this.text('.file', file)
    }

    if (hasFrame) {
      this.text('.frame', err.frame!.trim())
    }
    this.text('.stack', err.stack, links)

    this.root.querySelector('.window')!.addEventListener('click', (e) => {
      e.stopPropagation()
    })

    const copyBtn = this.root.querySelector('.copy-button')!
    let copyTimeoutId: ReturnType<typeof setTimeout> | undefined
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const copyText = [
        err.plugin ? `[plugin:${err.plugin}]` : '',
        message.trim(),
        err.loc
          ? `${file}:${err.loc.line}:${err.loc.column}`
          : err.id
            ? file
            : '',
        hasFrame ? err.frame!.trim() : '',
        err.stack ?? '',
      ]
        .filter(Boolean)
        .join('\n\n')
      copyToClipboard(copyText).then((copied) => {
        clearTimeout(copyTimeoutId)
        copyBtn.classList.toggle('copied', copied)
        copyBtn.setAttribute('aria-label', copied ? 'Copied' : 'Copy error')
        if (!copied) return
        copyTimeoutId = setTimeout(() => {
          copyBtn.classList.remove('copied')
          copyBtn.setAttribute('aria-label', 'Copy error')
        }, 2000)
      })
    })

    this.addEventListener('click', () => {
      this.close()
    })

    this.closeOnEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        this.close()
      }
    }

    document.addEventListener('keydown', this.closeOnEsc)
  }

  text(selector: string, text: string, linkFiles = false): void {
    const el = this.root.querySelector(selector)!
    if (!linkFiles) {
      el.textContent = text
    } else {
      let curIndex = 0
      let match: RegExpExecArray | null
      fileRE.lastIndex = 0
      while ((match = fileRE.exec(text))) {
        const { 0: file, index } = match
        const frag = text.slice(curIndex, index)
        el.appendChild(document.createTextNode(frag))
        const link = document.createElement('a')
        link.textContent = file
        link.className = 'file-link'
        link.onclick = () => {
          fetch(
            new URL(
              `${base}__open-in-editor?file=${encodeURIComponent(file)}`,
              import.meta.url,
            ),
          )
        }
        el.appendChild(link)
        curIndex += frag.length + file.length
      }
      if (curIndex < text.length) {
        el.appendChild(document.createTextNode(text.slice(curIndex)))
      }
    }
  }
  close(): void {
    this.parentNode?.removeChild(this)
    document.removeEventListener('keydown', this.closeOnEsc)
  }
}

export const overlayId = 'vite-error-overlay'

export class RuntimeErrorsToast extends HTMLElement {
  root: ShadowRoot
  private onClose: () => void

  constructor(
    errs: Error[],
    {
      toggleDetail,
      onClose,
    }: { toggleDetail: () => void; onClose: () => void },
  ) {
    super()
    this.onClose = onClose
    this.root = this.attachShadow({ mode: 'open' })
    this.root.appendChild(createRuntimeToastTemplate())
    const toast = this.root.querySelector('.runtime-toast')!
    toast.addEventListener('click', toggleDetail)

    const issueText = this.root.querySelector('.issue-text')!
    issueText.textContent = `${errs.length} Issue${errs.length > 1 ? 's' : ''}`

    const closeIcon = this.root.querySelector('.close-icon')!
    closeIcon.addEventListener('click', (e) => {
      e.stopPropagation()
      this.close()
    })
  }
  updateErrorList(errs: Error[]): void {
    const issueText = this.root.querySelector('.issue-text')!
    issueText.textContent = `${errs.length} Issue${errs.length > 1 ? 's' : ''}`
  }
  close(): void {
    this.parentNode?.removeChild(this)
    this.onClose()
  }
}

export const runtimeErrorsToastId = 'vite-runtime-errors-toast'

const { customElements } = globalThis // Ensure `customElements` is defined before the next line.
if (customElements && !customElements.get(overlayId)) {
  customElements.define(overlayId, ErrorOverlay)
}
if (customElements && !customElements.get(runtimeErrorsToastId)) {
  customElements.define(runtimeErrorsToastId, RuntimeErrorsToast)
}
