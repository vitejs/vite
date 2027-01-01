import directory from 'virtual:watch-path/directory'
import missingFile from 'virtual:watch-path/missing-file'

text('.watch-directory', directory)
text('.watch-missing-file', missingFile)

if (import.meta.hot) {
  import.meta.hot.accept('virtual:watch-path/directory', (mod) => {
    text('.watch-directory', mod.default)
  })
  import.meta.hot.accept('virtual:watch-path/missing-file', (mod) => {
    text('.watch-missing-file', mod.default)
  })
}

function text(el, text) {
  document.querySelector(el).textContent = text
}
