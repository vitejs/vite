import { shared } from './shared.js'
import './eager.css'

console.log(shared)
globalThis.load = () => import('./lazy.js')
