import './style.css'

const app = document.querySelector('#app')

if (!app) {
  throw new Error('The practice site root element is missing.')
}

app.innerHTML = `
  <div class="page" id="top">
    <header class="topbar">
      <a class="brand" href="#top" aria-label="Vite Practice Lab home">
        <span class="brand-mark" aria-hidden="true">V</span>
        <span>vite-practice</span>
      </a>
      <a
        class="top-link"
        href="https://github.com/vaddeyuvaraju1211-source/vite-practice"
        target="_blank"
        rel="noreferrer"
      >
        View repository <span aria-hidden="true">↗</span>
      </a>
    </header>

    <main>
      <section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy">
          <p class="eyebrow"><span class="eyebrow-dot"></span> A VITE-POWERED PRACTICE SITE</p>
          <h1 id="hero-title">Build fast.<br /><span>Ship confidently.</span></h1>
          <p class="intro">
            A small learning project built with Vite and published as a project site on GitHub Pages.
          </p>
          <div class="hero-actions">
            <button class="button button-primary" id="demo-button" type="button">
              Run the demo <span aria-hidden="true">→</span>
            </button>
            <a
              class="button button-secondary"
              href="https://vite.dev/guide/"
              target="_blank"
              rel="noreferrer"
            >
              Read the Vite guide <span aria-hidden="true">↗</span>
            </a>
          </div>
          <p class="demo-status" id="demo-status" aria-live="polite">Demo ready — try the button.</p>
        </div>

        <aside class="build-card" aria-label="Build status preview">
          <div class="build-card-top">
            <span class="build-label">BUILD STATUS</span>
            <span class="status-pill"><span class="status-dot"></span> Ready</span>
          </div>
          <h2>Ready for the web.</h2>
          <p>Source code in. Static site out.</p>
          <div class="terminal">
            <div class="terminal-heading"><span></span><span></span><span></span><span>terminal</span></div>
            <code><span class="terminal-prompt">$</span> npm run build</code>
            <div class="terminal-result">
              <span>dist/</span>
              <span class="result-tag">generated</span>
            </div>
          </div>
          <div class="build-card-footer">
            <span>Vite</span>
            <span>GitHub Pages</span>
            <span>Live</span>
          </div>
        </aside>
      </section>

      <section class="features" aria-label="What this demo shows">
        <article class="feature-card">
          <span class="feature-number">01 / DEVELOP</span>
          <h2>Fast feedback</h2>
          <p>Vite serves source files on demand for a quick local development loop.</p>
        </article>
        <article class="feature-card">
          <span class="feature-number">02 / BUILD</span>
          <h2>Production ready</h2>
          <p>A single build command creates a static bundle ready for hosting.</p>
        </article>
        <article class="feature-card">
          <span class="feature-number">03 / DEPLOY</span>
          <h2>Available anywhere</h2>
          <p>GitHub Pages makes this practice site reachable from any modern browser.</p>
        </article>
      </section>
    </main>

    <footer class="footer">
      <p>Personal learning fork of <a href="https://github.com/vitejs/vite">vitejs/vite</a>.</p>
      <p>Not the official Vite website.</p>
    </footer>
  </div>
`

const demoButton = document.querySelector('#demo-button')
const demoStatus = document.querySelector('#demo-status')
let demoRuns = 0

demoButton?.addEventListener('click', () => {
  demoRuns += 1
  demoStatus.textContent = `Demo running — button clicked ${demoRuns} ${demoRuns === 1 ? 'time' : 'times'}.`
})
