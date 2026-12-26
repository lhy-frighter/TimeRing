# 第三方组件与许可证说明

> 本文件由 `node scripts/build-third-party-notices.cjs` 依据 `package-lock.json` 的实际安装树生成，**请勿手工编辑**。
> 改了依赖之后重新生成即可：`npm run notices`。

## 这份文件说明什么

- **运行时依赖**会被打进安装包分发，是本文件的主体；数量与许可证分布见下表。
- **开发依赖**（构建、测试、类型检查）不随应用分发，只在末尾给出汇总数量，不逐个列许可证文本。
- 本项目自身代码的授权条件见 `package.json` 的 `license` 字段（见根目录 LICENSE）；本文件不改变任何上游组件的授权条件。

随源码分发的 Zod 见 [MIT 许可](licenses/zod-MIT.txt)。测试样本 raw/fixes-zh.txt 来自 stopwords-iso/stopwords-zh，见[原许可](licenses/stopwords-zh-MIT.txt)。apache/self/LICENSE 仅用于模拟许可识别。

## 运行时依赖许可证分布

| 许可证 | 组件数 |
| --- | ---: |
| MIT | 102 |
| Apache-2.0 | 47 |
| BSD-3-Clause | 13 |
| ISC | 6 |
| BSD-2-Clause | 4 |
| OFL-1.1 | 3 |
| BSD | 1 |
| (MIT OR WTFPL) | 1 |
| Unlicense | 1 |
| (MIT OR GPL-3.0-or-later) | 1 |
| (MIT AND Zlib) | 1 |
| (BSD-2-Clause OR MIT OR Apache-2.0) | 1 |
| 0BSD | 1 |
| **合计** | **182** |

### 需要人工复核的许可证

下列组件带有 copyleft / 非商用类条款，分发前需确认使用方式是否触发其义务（多数为双许可，可选宽松分支）：

- `jszip@3.10.1` — (MIT OR GPL-3.0-or-later)

## 运行时依赖清单

| 组件 | 版本 | 许可证 |
| --- | --- | --- |
| @anthropic-ai/sdk | 0.129.0 | MIT |
| @aws-sdk/client-bedrock-runtime | 3.1127.0 | Apache-2.0 |
| @aws-sdk/core | 3.981.0 | Apache-2.0 |
| @aws-sdk/credential-provider-env | 3.972.84 | Apache-2.0 |
| @aws-sdk/credential-provider-http | 3.972.86 | Apache-2.0 |
| @aws-sdk/credential-provider-http/node_modules/@smithy/node-http-handler | 4.14.2 | Apache-2.0 |
| @aws-sdk/credential-provider-ini | 3.973.30 | Apache-2.0 |
| @aws-sdk/credential-provider-login | 3.972.92 | Apache-2.0 |
| @aws-sdk/credential-provider-node | 3.972.97 | Apache-2.0 |
| @aws-sdk/credential-provider-process | 3.972.84 | Apache-2.0 |
| @aws-sdk/credential-provider-sso | 3.973.28 | Apache-2.0 |
| @aws-sdk/credential-provider-sso/node_modules/@aws-sdk/token-providers | 3.1166.0 | Apache-2.0 |
| @aws-sdk/credential-provider-web-identity | 3.972.90 | Apache-2.0 |
| @aws-sdk/eventstream-handler-node | 3.972.42 | Apache-2.0 |
| @aws-sdk/middleware-eventstream | 3.972.38 | Apache-2.0 |
| @aws-sdk/middleware-websocket | 3.972.66 | Apache-2.0 |
| @aws-sdk/nested-clients | 3.998.3 | Apache-2.0 |
| @aws-sdk/nested-clients/node_modules/@smithy/node-http-handler | 4.14.2 | Apache-2.0 |
| @aws-sdk/signature-v4-multi-region | 3.996.52 | Apache-2.0 |
| @aws-sdk/token-providers | 3.1127.0 | Apache-2.0 |
| @aws-sdk/types | 3.975.1 | Apache-2.0 |
| @aws-sdk/xml-builder | 3.972.43 | Apache-2.0 |
| @aws/lambda-invoke-store | 0.3.0 | Apache-2.0 |
| @babel/runtime | 7.29.13 | MIT |
| @earendil-works/pi-agent-core | 1.5.2 | MIT |
| @earendil-works/pi-ai | 1.5.2 | MIT |
| @earendil-works/pi-ai/node_modules/agent-base | 9.0.0 | MIT |
| @earendil-works/pi-ai/node_modules/http-proxy-agent | 9.1.0 | MIT |
| @earendil-works/pi-ai/node_modules/https-proxy-agent | 9.1.0 | MIT |
| @earendil-works/pi-schema | 1.5.2 | MIT |
| @earendil-works/pi-telemetry | 1.5.2 | MIT |
| @fontsource-variable/fraunces | 5.3.0 | OFL-1.1 |
| @fontsource-variable/inter | 5.3.0 | OFL-1.1 |
| @fontsource-variable/jetbrains-mono | 5.3.0 | OFL-1.1 |
| @google/genai | 2.21.0 | Apache-2.0 |
| @protobufjs/aspromise | 1.1.2 | BSD-3-Clause |
| @protobufjs/base64 | 1.1.2 | BSD-3-Clause |
| @protobufjs/codegen | 2.0.5 | BSD-3-Clause |
| @protobufjs/eventemitter | 1.1.1 | BSD-3-Clause |
| @protobufjs/fetch | 1.1.1 | BSD-3-Clause |
| @protobufjs/float | 1.0.2 | BSD-3-Clause |
| @protobufjs/path | 1.1.2 | BSD-3-Clause |
| @protobufjs/pool | 1.1.0 | BSD-3-Clause |
| @protobufjs/utf8 | 1.1.2 | BSD-3-Clause |
| @react-three/fiber | 8.18.0 | MIT |
| @react-three/fiber/node_modules/buffer | 6.0.3 | MIT |
| @react-three/fiber/node_modules/scheduler | 0.21.0 | MIT |
| @smithy/core | 3.41.0 | Apache-2.0 |
| @smithy/credential-provider-imds | 4.5.2 | Apache-2.0 |
| @smithy/fetch-http-handler | 5.8.1 | Apache-2.0 |
| @smithy/node-http-handler | 4.12.1 | Apache-2.0 |
| @smithy/signature-v4 | 5.7.5 | Apache-2.0 |
| @smithy/types | 4.20.0 | Apache-2.0 |
| @stablelib/base64 | 1.0.1 | MIT |
| @types/node | 20.19.43 | MIT |
| @types/prop-types | 15.7.15 | MIT |
| @types/react | 18.3.31 | MIT |
| @types/react-reconciler | 0.26.7 | MIT |
| @types/retry | 0.12.0 | MIT |
| @types/webxr | 0.5.24 | MIT |
| @xmldom/xmldom | 0.8.15 | MIT |
| adler-32 | 1.3.1 | Apache-2.0 |
| agent-base | 7.1.4 | MIT |
| base64-js | 1.5.1 | MIT |
| better-sqlite3 | 12.11.1 | MIT |
| bignumber.js | 9.3.1 | MIT |
| bindings | 1.5.0 | MIT |
| bl | 4.1.0 | MIT |
| bowser | 2.15.0 | MIT |
| buffer | 5.7.1 | MIT |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause |
| cfb | 1.2.2 | Apache-2.0 |
| chownr | 1.1.4 | ISC |
| codepage | 1.15.0 | Apache-2.0 |
| core-util-is | 1.0.3 | MIT |
| crc-32 | 1.2.2 | Apache-2.0 |
| csstype | 3.2.3 | MIT |
| data-uri-to-buffer | 4.0.1 | MIT |
| debug | 4.4.3 | MIT |
| decompress-response | 6.0.0 | MIT |
| deep-extend | 0.6.0 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| dingbat-to-unicode | 1.0.1 | BSD-2-Clause |
| duck | 0.1.12 | BSD |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 |
| end-of-stream | 1.4.5 | MIT |
| expand-template | 2.0.3 | (MIT OR WTFPL) |
| extend | 3.0.2 | MIT |
| fast-sha256 | 1.3.0 | Unlicense |
| fetch-blob | 3.2.0 | MIT |
| file-uri-to-path | 1.0.0 | MIT |
| formdata-polyfill | 4.0.10 | MIT |
| frac | 1.1.2 | Apache-2.0 |
| fs-constants | 1.0.0 | MIT |
| gaxios | 7.3.1 | Apache-2.0 |
| gcp-metadata | 8.1.2 | Apache-2.0 |
| github-from-package | 0.0.0 | MIT |
| google-auth-library | 10.9.1 | Apache-2.0 |
| google-logging-utils | 1.1.3 | Apache-2.0 |
| https-proxy-agent | 7.0.6 | MIT |
| ieee754 | 1.2.1 | BSD-3-Clause |
| immediate | 3.0.6 | MIT |
| inherits | 2.0.4 | ISC |
| ini | 1.3.8 | ISC |
| isarray | 1.0.0 | MIT |
| its-fine | 1.2.5 | MIT |
| its-fine/node_modules/@types/react-reconciler | 0.28.9 | MIT |
| js-tokens | 4.0.0 | MIT |
| json-bigint | 1.0.0 | MIT |
| json-schema-to-ts | 3.1.1 | MIT |
| jszip | 3.10.1 | (MIT OR GPL-3.0-or-later) |
| jszip/node_modules/readable-stream | 2.3.8 | MIT |
| jszip/node_modules/safe-buffer | 5.1.2 | MIT |
| jszip/node_modules/string_decoder | 1.1.1 | MIT |
| jwa | 2.0.1 | MIT |
| jws | 4.0.1 | MIT |
| lie | 3.3.0 | MIT |
| long | 5.3.2 | Apache-2.0 |
| loose-envify | 1.4.0 | MIT |
| lop | 0.4.2 | BSD-2-Clause |
| mammoth | 1.12.2 | BSD-2-Clause |
| mammoth/node_modules/argparse | 1.0.10 | MIT |
| mammoth/node_modules/bluebird | 3.4.7 | MIT |
| mammoth/node_modules/sprintf-js | 1.0.3 | BSD-3-Clause |
| mammoth/node_modules/xmlbuilder | 10.1.1 | MIT |
| mimic-response | 3.1.0 | MIT |
| minimist | 1.2.8 | MIT |
| mkdirp-classic | 0.5.3 | MIT |
| ms | 2.1.3 | MIT |
| napi-build-utils | 1.0.2 | MIT |
| node-abi | 3.95.0 | MIT |
| node-domexception | 1.0.0 | MIT |
| node-fetch | 3.3.2 | MIT |
| once | 1.4.0 | ISC |
| openai | 7.19.0 | Apache-2.0 |
| option | 0.2.4 | BSD-2-Clause |
| p-retry | 4.6.2 | MIT |
| p-retry/node_modules/retry | 0.13.1 | MIT |
| pako | 1.0.11 | (MIT AND Zlib) |
| partial-json | 0.1.7 | MIT |
| path-is-absolute | 1.0.1 | MIT |
| prebuild-install | 7.1.2 | MIT |
| process-nextick-args | 2.0.1 | MIT |
| protobufjs | 7.6.6 | BSD-3-Clause |
| proxy-agent-negotiate | 1.1.0 | MIT |
| pump | 3.0.4 | MIT |
| rc | 1.2.8 | (BSD-2-Clause OR MIT OR Apache-2.0) |
| rc/node_modules/strip-json-comments | 2.0.1 | MIT |
| react | 18.3.1 | MIT |
| react-dom | 18.3.1 | MIT |
| react-reconciler | 0.27.0 | MIT |
| react-reconciler/node_modules/scheduler | 0.21.0 | MIT |
| react-use-measure | 2.1.7 | MIT |
| readable-stream | 3.6.2 | MIT |
| safe-buffer | 5.2.1 | MIT |
| scheduler | 0.23.2 | MIT |
| semver | 7.8.5 | ISC |
| setimmediate | 1.0.5 | MIT |
| simple-concat | 1.0.1 | MIT |
| simple-get | 4.0.1 | MIT |
| ssf | 0.11.2 | Apache-2.0 |
| standardwebhooks | 1.3.0 | MIT |
| string_decoder | 1.3.0 | MIT |
| suspend-react | 0.1.3 | MIT |
| tar-fs | 2.1.5 | MIT |
| tar-stream | 2.2.0 | MIT |
| three | 0.160.0 | MIT |
| ts-algebra | 2.0.0 | MIT |
| tslib | 2.8.1 | 0BSD |
| tunnel-agent | 0.6.0 | Apache-2.0 |
| underscore | 1.13.8 | MIT |
| undici | 6.28.0 | MIT |
| undici-types | 6.21.0 | MIT |
| util-deprecate | 1.0.2 | MIT |
| web-streams-polyfill | 3.3.3 | MIT |
| wmf | 1.0.2 | Apache-2.0 |
| word | 0.3.0 | Apache-2.0 |
| wrappy | 1.0.2 | ISC |
| ws | 8.23.0 | MIT |
| xlsx | 0.18.5 | Apache-2.0 |
| zod | 3.25.76 | MIT |
| zustand | 3.7.2 | MIT |

## 开发依赖

共 564 个（构建/测试/类型工具，不随应用分发）：

- MIT：407 个
- ISC：50 个
- UNKNOWN：48 个
- Apache-2.0：18 个
- BSD-2-Clause：14 个
- BSD-3-Clause：12 个
- BlueOak-1.0.0：8 个
- (MIT OR CC0-1.0)：2 个
- Python-2.0：1 个
- CC-BY-4.0：1 个
- WTFPL OR ISC：1 个
- WTFPL：1 个
- (WTFPL OR MIT)：1 个

## 需要随发行版一起提供的内容

1. 本文件；
2. `package.json` 的 `license` 字段所指向的许可全文（本项目自身授权）；
3. 各上游组件的完整许可证文本——正式发布前建议用 `npx license-checker --production --csv` 或打包工具的第三方声明功能导出一次，附在安装目录 `licenses/` 下。

<!-- lockfileVersion=3 generated=2026-12-26T03:05:07.172Z runtime=182 dev=564 -->
