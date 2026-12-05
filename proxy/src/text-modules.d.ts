// Text modules: wrangler bundles *.txt as a string by default; vitest.config.ts does the same in tests.
declare module "*.txt" {
  const text: string;
  export default text;
}
