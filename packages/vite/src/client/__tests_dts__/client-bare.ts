import icon from './icon.svg'

// @ts-expect-error Neither *.module.css nor *.css should match a missing file
export { default as styles } from './missing.module.css'

icon satisfies string
import.meta.env.MODE satisfies string
import.meta.hot?.accept()
