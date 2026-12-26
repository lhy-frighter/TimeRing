/** 注册 scripts/lib/ts-resolve-hook.mjs（配合 node --import 使用）。 */
import { register } from 'node:module';

register(new URL('./ts-resolve-hook.mjs', import.meta.url).href);
