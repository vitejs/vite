<script module>
  import { nanoid } from 'nanoid'
  export { snippet }
</script>

{#snippet snippet()}
  <p>{nanoid()}</p>
{/snippet}
