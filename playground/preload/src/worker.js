let preloadError
self.addEventListener('vite:preloadError', (event) => {
  preloadError = event.payload
})

try {
  const { default: message } = await import('./lazy.js')
  self.postMessage({ message })
} catch (error) {
  self.postMessage({
    error: error.message,
    preloadError: preloadError?.message,
  })
}
