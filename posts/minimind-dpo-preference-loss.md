---
title: DPO 为什么能学会偏好：从好坏答案到可反传的 Loss
date: 2026-12-08
tags: [LLM, MiniMind, DPO, Alignment, Preference Learning]
author: yangwei
excerpt: 用MiniMind真实偏好样本，推导当前模型与参考模型的比较、z的正负和梯度更新方向。
---

SFT 给出一个示范回答，DPO 则给出同一问题的两个回答，标出哪个更受偏好。难点在于怎样把“人更喜欢这个”转换成模型参数可以优化的目标。DPO 的做法是比较当前模型和冻结参考模型对两种回答的相对得分，用一个分类式 Loss 调整偏好。

**DPO 是 Direct Preference Optimization，直接偏好优化；偏好可以由人标，也可以由 AI 或规则辅助生成，不限定为人类反馈。** 本篇解释算法与真实样本，尚未进行本机 DPO 训练。

![成对回答、两个模型与偏好Loss](assets/dpo/dpo-flow.png)

## 1. MiniMind 的真实成对数据

配套 `dpo.jsonl` 第 8305 条是一个很直观的例子。问题为：

> 有一分子水中有两个氢原子和一个氧原子。72个水分子中有多少个氢原子？

`chosen` 回答每个分子有 2 个氢原子，计算出 $2\times72=144$；`rejected` 虽然中间也算出 144，却又凭空加入条件，把最后结果说成 216。这一对既包含答案正确性差异，也包含逻辑一致性差异。

文件中的 chosen、rejected 各是一段由 role/content 组成的对话，不只是单独的答案字符串。两个分支的问题上下文应一致，区别位于被比较的回答。与 SFT 相比，训练信号是相对选择，而不是只有一个示范答案。

## 2. 给已知答案打分，不先让模型生成

设问题为 $x$，偏好回答为 $y_w$，较差回答为 $y_l$。对任意一个已知答案，模型计算其条件 log 概率：

$$
\log\pi_\theta(y\mid x)=\sum_{t=1}^{N}\log\pi_\theta(y_t\mid x,y_{<t})
$$

这里用答案位置的 token 分数求和，问题和 PAD 不参与答案得分。答案已知，可以 teacher forcing 并行前向，无须在每次 DPO 更新前重新采样生成。标准做法也不是对答案 token 的 log 概率先取长度平均；如果改成平均，就改变了优化目标，需要另行说明。

当前模型 $\pi_\theta$ 参与梯度，参考模型 $\pi_{ref}$ 冻结。本次学习所用的 MiniMind 脚本从同一份 SFT 权重初始化这两个模型。参考模型保留训练开始时的快照，它提供比较基准，而不是一个额外训练的“好坏评分头”。

## 3. 两次“好减差”，再比较改善量

定义：

$$
z=\left[\log\pi_\theta(y_w\mid x)-\log\pi_\theta(y_l\mid x)\right]
-\left[\log\pi_{ref}(y_w\mid x)-\log\pi_{ref}(y_l\mid x)\right]
$$

示意得分如下，数值不来自本机实测：

| 模型 | 好答案log概率 | 差答案log概率 | 好减差 |
|---|---:|---:|---:|
| 冻结参考模型 | -10 | -8 | -2 |
| 当前模型 | -9 | -8 | -1 |

此时 $z=(-1)-(-2)=1$，表示当前模型相对参考模型更偏好好答案。好答案的绝对 log 概率仍然比差答案低，但相对偏好已经改善。因此 z 为正不等于好答案已经在绝对意义上更可能生成。

## 4. Loss 为什么总是推动 z 增大

标准 DPO 的成对 Loss 为：

$$
L_{DPO}=-\log\sigma(\beta z),\qquad\beta>0
$$

$\sigma(\beta z)$ 可以理解为这个偏好比较模型对“标注更喜欢好答案”的预测概率。它不是整段好答案的原始生成概率，也不是 `log(z)`，所以 z 为负仍可正常计算。

取 $\beta=1$ 仅为展示数值：

| z | sigmoid(z) | Loss |
|---:|---:|---:|
| -2 | 0.119 | 2.127 |
| 0 | 0.500 | 0.693 |
| 2 | 0.881 | 0.127 |
| 4 | 0.982 | 0.018 |

z 增大时，sigmoid 接近 1，其 log 从负数接近 0，前面的负号使 Loss 下降。导数为：

$$
\frac{\partial L}{\partial z}=-\beta\sigma(-\beta z)
$$

它对正负 z 都为负，所以梯度下降在局部都倾向增大 z。负 z 不会让目标反转成偏好差答案；相对偏好较差时，推动改善的力度通常更大，已经改善较多时力度减小。参数各自向哪个方向变化，还要通过链式法则决定，不能理解成所有权重都增大。

## 5. 对应到一次训练更新

下面是教学简化代码，假定四个变量已经是每条答案的 log 概率和：

```python
# reference_* 在 no_grad 下计算，参考模型参数冻结。
z = (train_good_logp - train_bad_logp
     - reference_good_logp + reference_bad_logp)
loss = -torch.nn.functional.logsigmoid(beta * z).mean()
optimizer.zero_grad(set_to_none=True)
loss.backward()
optimizer.step()
```

好、差分支可以拼成同一个 batch 并行计算，参考分支不保留反传图。一次前向不等于一次自回归生成；也没有“固定推理四次才能反向一次”的算法要求。batch 划分、梯度累积和参数更新频率由实现决定。

DPO 可以全参数更新，也可以配合 LoRA。它的“直接”指无需先独立训练奖励模型、再进行在线强化学习采样循环；并不表示不需要参考模型或没有数据质量成本。参考策略还与偏离初始策略的约束有关，完整理论推导可进一步阅读原论文。

## 6. 真正容易出错的是偏好数据

如果好答案总是又长又礼貌，差答案总是又短又生硬，即使标注本来关注事实准确性，模型也可能学到长度和语气这些捷径。偏好标准要明确，尽量控制无关差异；差答案应具有值得区分的错误，而不是全部由明显乱码构成。

本机配套文件约 53.65MB，包含英文和中文数据。有些问题缺少上下文，例如仅写 `continue`，也有不容易判断偏好理由的记录。字段叫 chosen 不代表内容必然正确；使用前需要审查提示一致性、标注理由、语言分布和截断后是否保留两边的有效回答。

对本次约 498 万参数模型，先评估 SFT 的指令遵循与提取能力，再决定 DPO 是否能解决当前问题。偏好优化不保证为模型补齐基础知识或数学能力。

## 参考与实现

算法背景见 [DPO 原论文](https://arxiv.org/abs/2305.18290)。本篇与 [MiniMind 的 dpo_loss](https://github.com/jingyaogong/minimind/blob/96de8920ad12d888fb5c1c8ab4a42065f4c2ed98/trainer/train_dpo.py) 及 [DPODataset](https://github.com/jingyaogong/minimind/blob/96de8920ad12d888fb5c1c8ab4a42065f4c2ed98/dataset/lm_dataset.py) 对照；真实样本来自 [项目配套数据集](https://www.modelscope.cn/datasets/gongjy/minimind_dataset/files)。本文没有声称这些偏好标注都由人类完成。
