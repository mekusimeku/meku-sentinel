/**
 * Entry of app.js, the single first-paint bundle. index.html loads it with
 * <script type="module" integrity="sha384-…">; it has no static imports, so no byte of first-paint
 * JavaScript runs unless it passed Subresource Integrity. It exports the first-paint ABI (shared.ts)
 * that lazy chunks import from "./app.js", then boots the UI (main.ts).
 */
export * from './shared';
import './main';
