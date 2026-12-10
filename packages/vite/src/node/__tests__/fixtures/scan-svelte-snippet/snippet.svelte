<script module>
  import colors from 'picocolors'
  export { snippet }
</script>

{#snippet snippet()}
  <p>{colors.green('Hello')}</p>
{/snippet}
