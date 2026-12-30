const file = './dep.mjs'

export default {
  define: { dep: (await import(file)).default },
}
