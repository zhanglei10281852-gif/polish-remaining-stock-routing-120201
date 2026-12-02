// 资料加载：只负责读 JSON 与基础外层校验；领域校验在引擎构造时进行。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CaseFormatError } from './errors.mjs';

export const bundledCasePath = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

export async function loadCaseFile(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CaseFormatError(`无法读取资料文件 ${path}：${error.message}`);
  }
  if (!text.trim()) throw new CaseFormatError(`资料文件为空：${path}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new CaseFormatError(`资料不是合法 JSON：${path}（${error.message}）`);
  }
  if (data === null || Array.isArray(data) || typeof data !== 'object') {
    throw new CaseFormatError(`JSON 资料应为对象：${path}`);
  }
  return data;
}
