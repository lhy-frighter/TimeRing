/**
 * 存储模式门的用户语言（只此一份）。
 *
 * 背景：主进程 `gp:data:command` 有一道统一的存储模式门——未迁移到本地档案时
 * 一律 fail-closed 返回 `ERR_NOT_MIGRATED`（判定 `electron/main.cjs:1579`，门在
 * `electron/main.cjs:2364`）。这是刻意的安全设计，不能改，但**用户不该看到错误码**：
 * 一句「读取知识地图失败。（ERR_NOT_MIGRATED）」会让人以为后端没接上、或者产品要连
 * 外部笔记库，把「档案还没存到本机」误解成「功能坏了」。
 *
 * 所以任何页面遇到这个码，都从这里取同一套文案：一句人话 + 一个下一步。
 * 别的失败码仍由各页自己处理（它们的含义各不相同，不合并）。
 */

export interface StorageGateCopy {
  /** 一句标题：说明现在是什么状态 */
  title: string;
  /** 一句原因：为什么打不开 */
  body: string;
  /** 一个动作：把档案存到本机 */
  action: string;
}

export function isStorageGate(code: string | undefined | null): boolean {
  return code === 'ERR_NOT_MIGRATED';
}

/** what 用页面自己的说法，例如「知识地图」「长期场景」「能力证据」 */
export function storageGateCopy(what: string): StorageGateCopy {
  return {
    title: `${what}要等档案存到本机后才能看`,
    body: '你现在的记录还放在浏览器里。把档案存到本机之后，这里的内容会自动出现，之后也不会再丢。',
    action: '把档案存到本机',
  };
}

/** 技术细节：只在用户主动展开时出现，不占正文 */
export const STORAGE_GATE_TECH = 'ERR_NOT_MIGRATED：当前档案还没迁移到本地文件后端，这条读取被存储模式门拒绝（fail-closed）。';
