import iconUrl from './icon.svg'

document.body.dataset.icon = iconUrl

document.querySelector('#load-edited').addEventListener('click', async () => {
  const { value } = await import('./edited.js')
  document.querySelector('.edited').textContent = value
})

// never called: it only has to give stable.js a chunk of its own
export const loadStable = () => import('./stable.js')
