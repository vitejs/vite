import directory from 'virtual:watch-path/directory'
import missingFile from 'virtual:watch-path/missing-file'

document.querySelector('.watch-directory').textContent = directory
document.querySelector('.watch-missing-file').textContent = missingFile
