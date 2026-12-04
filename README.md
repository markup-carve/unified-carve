# unified-carve

`unified-carve` connects [Carve](https://markup-carve.github.io/carve/) documents to unified, remark, and rehype. It parses Carve into mdast and writes mdast back to Carve.

## Install

Requires Node.js 20 or newer and Git. The package is installed from GitHub; its Carve engine dependency is pinned to a Git commit.

```sh
npm install github:markup-carve/unified-carve unified remark-rehype rehype-stringify
```

## Usage

```js
import { unified } from 'unified'
import remarkRehype from 'remark-rehype'
import rehypeStringify from 'rehype-stringify'
import { carveParse } from '@markup-carve/unified-carve'

const file = await unified()
  .use(carveParse)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeStringify, { allowDangerousHtml: true })
  .process('/Hello/, *Carve*.')

console.log(String(file))
// <p><em>Hello</em>, <strong>Carve</strong>.</p>
```

## Documentation

- [Carve documentation](https://markup-carve.github.io/carve/)
- [unified-carve API and behavior](docs/README.md)

## License

[MIT](LICENSE)
