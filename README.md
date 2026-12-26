# dense-doc

面向持久化技术文档与跨 Agent 交接产物的高信息密度原生 Markdown 重构与核验 Skill 项目。

## 目录结构

| 路径 | 职责 |
|---|---|
| `SKILL.md` | Agent 触发描述、三大铁律、原生结构选择器与三步核验工作流 |
| `scripts/audit_density.mts` | 零外部依赖单文件 TypeScript 确定性核验 CLI（Node `>=22.18` 原生直跑） |
| `references/patterns-and-examples.md` | 中英混排技术文档脱水对照范例与空白子智能体盲测探针模板 |

## 全局安装

```bash
ln -sfn "$(pwd)" ~/.agents/skills/dense-doc
```

## CLI 核验与自测

```bash
# 查看版本与内置回归测试
node scripts/audit_density.mts --version
node scripts/audit_density.mts --selftest

# 成对压缩核验（默认 --max-cr auto 按原文 AST 水分画像自适应计算压缩上限，支持 --max-cr <float> 覆盖）
node scripts/audit_density.mts --target <dense.md> --source <raw.md>

# 独立高密文档核验（M2 结构化率/散文墙 + M3 解耦度 + M4 密度卫生 + M5 快照纯净度）
node scripts/audit_density.mts --target <doc.md>
```

## 退出码契约

| 退出码 | 含义 |
|---|---|
| `0` | `PASS`：所有启用门禁零违规通过 |
| `1` | `FAIL`：存在至少 1 项密度、耦合、套话或快照纯净度违规 |
| `2` | CLI 参数错误或目标文件不存在 |
