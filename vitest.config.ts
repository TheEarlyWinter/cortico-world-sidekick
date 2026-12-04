import { defineConfig } from 'vitest/config';

// cortico 以 .ts 源码发布，别名必须指向本包 node_modules 里的那份，
// 不能写死任何本机 SDK 路径。
const corticoRoot = new URL('./node_modules/cortico/src', import.meta.url).pathname;

export default defineConfig({
  resolve: {
    alias: {
      cortico: corticoRoot.replace(/^\/([A-Za-z]:)/, '$1'),
    },
  },
});
