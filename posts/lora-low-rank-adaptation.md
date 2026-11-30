---
title: 深入理解 LoRA：从网络结构到低秩微调原理
date: 2026-11-30
tags: [LLM, LoRA, PEFT, Transformer, PyTorch, MiniMind]
author: yangwei
excerpt: 结合 MiniMind 的 Transformer 结构，从低秩增量、参数初始化、反向传播到权重合并，理解 LoRA 的原理与实现。
---

# 深入理解 LoRA：从网络结构到低秩微调原理

## 1. 前言

在大语言模型的训练过程中，通常需要先通过大规模语料进行预训练，再通过监督微调（SFT）等方式，使模型适应特定任务。

传统的全参数微调（Full Fine-Tuning）需要更新模型中的全部可训练参数。然而，随着模型参数规模不断增大，全参数微调所需的显存、计算资源以及模型存储成本也随之增加。

是否可以在保留原始模型能力的基础上，只训练少量参数，就实现模型的任务适配？

LoRA 正是为了解决这一问题而提出的。

LoRA（Low-Rank Adaptation，低秩适配）是微软研究人员于 2021 年提出的一种参数高效微调方法（Parameter-Efficient Fine-Tuning，PEFT）。

**其核心思想是：冻结原始模型权重，通过新增的低秩分支学习权重增量，从而以较少的可训练参数实现模型微调。**

本文将结合 MiniMind 的 Transformer 网络结构，从矩阵运算、网络结构、梯度更新以及推理部署等角度介绍 LoRA 的实现原理。

## 2. 从全参数微调说起

以 Transformer 中 Attention 的 Q 投影层为例。

Attention 中的 Q、K、V 并不是直接从输入特征中拆分得到的，而是分别通过三个线性投影层计算：



<img src="assets/lora/math-001.svg" alt="Q=XW_Q" width="88" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-002.svg" alt="K=XW_K" width="91" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-003.svg" alt="V=XW_V" width="88" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



其中：

- <img src="assets/lora/math-004.svg" alt="X" width="17" height="14" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：输入隐藏特征。
- <img src="assets/lora/math-005.svg" alt="W_Q" width="31" height="19" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：Q 投影层的权重矩阵。
- <img src="assets/lora/math-006.svg" alt="W_K" width="32" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：K 投影层的权重矩阵。
- <img src="assets/lora/math-007.svg" alt="W_V" width="31" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：V 投影层的权重矩阵。

以 MiniMind 的一个 Dense 配置为例：

| 配置项 | 数值 |
|---|---:|
| hidden_size | 768 |
| num_hidden_layers | 8 |
| num_attention_heads | 8 |
| num_key_value_heads | 4 |
| head_dim | 96 |

因此，Q 投影矩阵的维度为：



<img src="assets/lora/math-008.svg" alt="W_Q\in\mathbb{R}^{768\times768}" width="121" height="23" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



仅一个 Q 投影层，就包含：



<img src="assets/lora/math-009.svg" alt="768\times768=589824" width="165" height="15" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



个权重参数。

假设预训练完成后的权重为 <img src="assets/lora/math-010.svg" alt="W_0" width="27" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />，经过全参数微调后得到新的权重 <img src="assets/lora/math-011.svg" alt="W_1" width="27" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />，那么可以将微调过程表示为：



<img src="assets/lora/math-012.svg" alt="W_1=W_0+\Delta W" width="139" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



其中，<img src="assets/lora/math-013.svg" alt="\Delta W" width="37" height="15" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" /> 表示微调前后的权重变化量。

传统全参数微调直接更新原始权重矩阵中的参数。

LoRA 则换了一种思路：既然微调的最终结果可以表示为原始权重与权重增量之和，那么是否可以冻结原始权重，只学习这个增量？

当然，如果直接训练一个完整的 <img src="assets/lora/math-014.svg" alt="\Delta W" width="37" height="15" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />，需要训练的参数数量依然没有减少。

因此，LoRA 进一步引入了低秩矩阵分解。

## 3. LoRA 的核心原理

LoRA 不直接训练完整的权重增量矩阵，而是使用两个较小的矩阵表示它：



<img src="assets/lora/math-015.svg" alt="\Delta W=AB" width="91" height="16" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



假设原始权重矩阵的维度为：



<img src="assets/lora/math-016.svg" alt="W_0\in\mathbb{R}^{d_{in}\times d_{out}}" width="116" height="21" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



那么新增的两个矩阵分别为：



<img src="assets/lora/math-017.svg" alt="A\in\mathbb{R}^{d_{in}\times r}" width="88" height="19" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-018.svg" alt="B\in\mathbb{R}^{r\times d_{out}}" width="93" height="19" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



其中，<img src="assets/lora/math-019.svg" alt="r" width="9" height="9" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" /> 是 LoRA 的秩参数（Rank），通常远小于输入和输出维度。

因此：



<img src="assets/lora/math-020.svg" alt="W_1=W_0+AB" width="132" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



考虑标准 LoRA 中的缩放系数后：



<img src="assets/lora/math-021.svg" alt="W_1=W_0+\frac{\alpha}{r}AB" width="153" height="35" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



对应的前向传播过程为：



<img src="assets/lora/math-022.svg" alt="Y=XW_0+\frac{\alpha}{r}XAB" width="173" height="35" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



其中：

- <img src="assets/lora/math-023.svg" alt="W_0" width="27" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：原始预训练权重，训练期间冻结。
- <img src="assets/lora/math-024.svg" alt="A" width="15" height="14" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：可训练的降维矩阵。
- <img src="assets/lora/math-025.svg" alt="B" width="15" height="14" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：可训练的升维矩阵。
- <img src="assets/lora/math-026.svg" alt="r" width="9" height="9" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：低秩分支的中间维度。
- <img src="assets/lora/math-027.svg" alt="\alpha" width="13" height="9" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />：控制增量分支缩放比例的超参数。

本文统一采用输入右乘权重矩阵的数学记法，与 PyTorch 中 Linear 权重的实际存储方向互为转置。

### 3.1 网络结构

从网络结构角度来看，LoRA 实际上是在原始线性层旁边增加了一个并行的增量分支。

![LoRA 冻结分支与低秩增量分支](assets/lora/lora-branch.png)

假设输入包含 10 个 token，batch_size 为 1，Rank 为 8。

整个计算过程中的 Tensor Shape 如下：

| 计算过程 | Tensor Shape |
|---|---|
| 输入 X | [1,10,768] |
| 原始分支 XW₀ | [1,10,768] |
| LoRA 降维 XA | [1,10,8] |
| LoRA 升维 XAB | [1,10,768] |
| 两个分支逐元素相加 | [1,10,768] |

需要注意以下几点：

- 原始分支仍然参与前向传播。
- LoRA 分支与原始分支并行计算。
- A、B 两个线性层之间没有非线性激活函数。
- 两个分支的输出通过逐元素相加进行融合，而不是 Concat。
- 添加 LoRA 不会改变原始线性层的输入和输出维度。

如果熟悉 YOLO 等目标检测网络，可以将 LoRA 类比为：在原始的 1×1 Conv 旁边增加一个由降维卷积和升维卷积组成的线性瓶颈分支，冻结原始卷积，只训练新增分支。

## 4. 为什么称为低秩适配？

LoRA 中的“低秩”，指的是权重增量矩阵的秩受到限制。

为了便于理解，假设原始权重矩阵的维度为 4×4，并设置 Rank 为 1。

此时：



<img src="assets/lora/math-028.svg" alt="A=
\begin{bmatrix}
1\\
2\\
3\\
4
\end{bmatrix}" width="76" height="101" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-029.svg" alt="B=
\begin{bmatrix}
1&amp;2&amp;3&amp;4
\end{bmatrix}" width="148" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



两个矩阵相乘得到：



<img src="assets/lora/math-030.svg" alt="\Delta W=AB=
\begin{bmatrix}
1&amp;2&amp;3&amp;4\\
2&amp;4&amp;6&amp;8\\
3&amp;6&amp;9&amp;12\\
4&amp;8&amp;12&amp;16
\end{bmatrix}" width="258" height="101" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



虽然最终生成了一个 4×4 的矩阵，但是可以发现：

- 第二行是第一行的 2 倍。
- 第三行是第一行的 3 倍。
- 第四行是第一行的 4 倍。

矩阵中只有一个线性独立的行方向，因此该矩阵的秩为 1。

对于任意两个矩阵 A 和 B，都有：



<img src="assets/lora/math-031.svg" alt="\operatorname{rank}(AB)
\leq
\min(\operatorname{rank}(A),\operatorname{rank}(B))" width="299" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



因此，当 LoRA 的中间维度为 <img src="assets/lora/math-032.svg" alt="r" width="9" height="9" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" /> 时：



<img src="assets/lora/math-033.svg" alt="\operatorname{rank}(\Delta W)\leq r" width="124" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



即使最终得到的增量矩阵维度为 768×768，它的秩也不会超过设定的 Rank。

**需要特别注意：LoRA 限制的是权重增量矩阵的秩，而不是原始权重矩阵的秩。**

原始权重矩阵并没有被降维或者压缩。

### 4.1 为什么低秩增量也能够完成微调？

LoRA 背后的经验性假设是：对于已经完成预训练的大语言模型，在适应某个下游任务时，权重变化可能具有较低的内在秩。

例如，一个已经具备编程能力的大语言模型，现在需要通过微调使其更加擅长生成 SQL。

此时，模型可能并不需要重新学习全部语言知识，而只需要对已有能力进行针对性的调整。

LoRA 通过限制权重变化的自由度，在模型表达能力和训练成本之间取得平衡。

当然，低秩增量能够有效完成微调并不是一个普遍成立的数学保证。对于复杂任务，过小的 Rank 可能限制模型的适配能力。

## 5. LoRA 能够减少多少训练参数？

对于一个普通的线性层，其权重参数量为：



<img src="assets/lora/math-034.svg" alt="N_{full}=d_{in}\times d_{out}" width="145" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



使用 LoRA 后，可训练参数量为：



<img src="assets/lora/math-035.svg" alt="N_{LoRA}=d_{in}\times r+r\times d_{out}" width="223" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



整理得到：



<img src="assets/lora/math-036.svg" alt="N_{LoRA}=r(d_{in}+d_{out})" width="182" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



仍然以 MiniMind 的 Q 投影层为例：



<img src="assets/lora/math-037.svg" alt="d_{in}=d_{out}=768" width="136" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



假设 Rank 为 8，则：



<img src="assets/lora/math-038.svg" alt="N_{LoRA}=768\times8+8\times768=12288" width="301" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



与全参数微调进行对比：

| 微调方式 | 可训练参数量 | 参数占比 |
|---|---:|---:|
| Full Fine-Tuning | 589,824 | 100% |
| LoRA Rank=4 | 6,144 | 1.04% |
| LoRA Rank=8 | 12,288 | 2.08% |
| LoRA Rank=16 | 24,576 | 4.17% |
| LoRA Rank=32 | 49,152 | 8.33% |
| LoRA Rank=64 | 98,304 | 16.67% |

当 Rank 为 8 时，可训练参数量仅为原来的 2.08%，约减少至原来的 1/48。

但这里减少的是**可训练参数量**，而不是整个模型的参数量。

原始模型权重仍然需要加载到内存或显存中，并参与前向传播。

LoRA 主要减少的是：

- 可训练参数对应的梯度存储。
- Adam 等优化器的状态存储。
- 部分反向传播计算。
- 微调权重的存储成本。

因此，可训练参数减少 48 倍，并不意味着整体训练显存也会减少 48 倍。

## 6. LoRA 可以添加到哪些网络层？

LoRA 并不是一种固定的 Transformer 网络结构，而是一种可以灵活应用于不同权重矩阵的微调机制。

以 Transformer Block 为例：

![MiniMind Transformer Block 中可添加 LoRA 的位置](assets/lora/minimind-lora-block.png)

[查看 SVG 高清原图](https://raw.githubusercontent.com/yangwei2future/yangwei/refs/heads/main/posts/assets/lora/minimind-lora-block.svg)

图中绿色模块均可以选择添加 LoRA 分支。

常见的目标模块包括：

| 模块 | 作用 | 权重维度示例 |
|---|---|---|
| q_proj | Query 投影 | 768×768 |
| k_proj | Key 投影 | 768×384 |
| v_proj | Value 投影 | 768×384 |
| o_proj | Attention 输出投影 | 768×768 |
| gate_proj | FFN 门控投影 | 768×2432 |
| up_proj | FFN 升维投影 | 768×2432 |
| down_proj | FFN 降维投影 | 2432×768 |

这里的维度基于本文采用的 MiniMind Dense、GQA 配置示例，并非所有版本的固定配置。

开发人员可以根据实际任务决定：

- 哪些 Transformer Block 需要添加 LoRA。
- 哪些线性层需要添加 LoRA。
- 不同线性层分别使用多大的 Rank。
- 是否额外训练其他模型参数。

例如，只给 Q、V 投影层添加 LoRA：



<img src="assets/lora/math-039.svg" alt="Q=X(W_Q+\Delta W_Q)" width="173" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-040.svg" alt="K=XW_K" width="91" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-041.svg" alt="V=X(W_V+\Delta W_V)" width="172" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



此时，原始的 Q、K、V 权重矩阵均保持冻结，只有 Q、V 对应的增量分支参与参数更新。

需要注意的是，即使 K 投影层的权重被冻结，前面网络层的 LoRA 仍然可能改变输入特征 X，进而改变 K 的计算结果。

**冻结的是模型参数，而不是中间特征，也不是计算过程。**

### 6.1 不同目标模块的参数量对比

假设模型包含 8 个 Transformer Block，所有选中的模块均采用 Rank=8：

| LoRA 注入范围 | 新增可训练参数量 |
|---|---:|
| 仅 q_proj | 98,304 |
| q_proj、v_proj | 172,032 |
| Attention 全部投影层 | 344,064 |
| FFN 全部投影层 | 614,400 |
| Attention + FFN | 958,464 |

以上仅统计新增的 LoRA 参数，不包含额外解冻的原始模型参数。

注入范围越广，通常意味着更大的适配空间，但也会增加训练成本。具体效果需要通过实验验证。

## 7. LoRA 参数如何初始化？

标准 LoRA 通常采用一种非对称初始化策略：

- 矩阵 A：随机初始化。
- 矩阵 B：初始化为全零矩阵。

因此，在训练开始之前：



<img src="assets/lora/math-042.svg" alt="\Delta W=AB=0" width="127" height="16" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



模型的前向传播结果为：



<img src="assets/lora/math-043.svg" alt="Y=XW_0+XAB=XW_0" width="221" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



也就是说，刚添加 LoRA 分支时，模型的输出与原始预训练模型保持一致。

这样可以避免随机初始化的增量分支在训练开始时直接扰动原始模型。

### 7.1 为什么不能将 A、B 都初始化为零？

暂时忽略缩放系数，假设：



<img src="assets/lora/math-044.svg" alt="G=\frac{\partial L}{\partial\Delta W}" width="97" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



根据链式法则：



<img src="assets/lora/math-045.svg" alt="\frac{\partial L}{\partial A}=GB^T" width="101" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-046.svg" alt="\frac{\partial L}{\partial B}=A^TG" width="101" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



如果 A 和 B 同时初始化为零，则：



<img src="assets/lora/math-047.svg" alt="\frac{\partial L}{\partial A}=0" width="70" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-048.svg" alt="\frac{\partial L}{\partial B}=0" width="70" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



两个矩阵都无法通过普通梯度下降获得有效更新。

而当 A 随机初始化、B 初始化为零时：

- 第一次反向传播中，A 的梯度为零。
- B 可以获得非零梯度并进行更新。
- 随着 B 的更新，A 在后续训练中也可以获得非零梯度。

这就是 LoRA 非对称初始化的原因。

## 8. LoRA 的训练与反向传播

LoRA 并没有改变语言模型原有的训练目标。

以 SFT 为例，假设用户问题为：

> 你来自哪里？

标准答案为：

> 中国

假设答案被切分为「中」「国」两个 token，暂时忽略 EOS。

模型通过一次前向传播，计算两个有效预测位置的 Loss：



<img src="assets/lora/math-049.svg" alt="L_1=-\ln P(\text{中})" width="134" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />





<img src="assets/lora/math-050.svg" alt="L_2=-\ln P(\text{国})" width="134" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



最终得到平均 Loss：



<img src="assets/lora/math-051.svg" alt="L=\frac{L_1+L_2}{2}" width="114" height="40" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



随后执行反向传播：

```python
optimizer.zero_grad()

loss.backward()

optimizer.step()
```

整个训练过程与普通 SFT 基本一致，区别在于参数更新的范围。

| 参数 | 参与前向传播 | 计算参数梯度 | 更新参数 |
|---|---|---|---|
| 原始权重 W₀ | 是 | 否 | 否 |
| LoRA 矩阵 A | 是 | 是 | 是 |
| LoRA 矩阵 B | 是 | 是 | 是 |

冻结原始权重通常通过设置 `requires_grad=False` 实现。

但是，冻结权重并不意味着梯度无法经过该线性层继续传播。

假设：



<img src="assets/lora/math-052.svg" alt="Y=X(W_0+sAB)" width="160" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



其中：



<img src="assets/lora/math-053.svg" alt="s=\frac{\alpha}{r}" width="56" height="35" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



那么输入 X 的梯度为：



<img src="assets/lora/math-054.svg" alt="\frac{\partial L}{\partial X}
=
\frac{\partial L}{\partial Y}
(W_0+sAB)^T" width="210" height="41" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



即使 <img src="assets/lora/math-055.svg" alt="W_0" width="27" height="17" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" /> 不需要计算自身的参数梯度，它仍然可以参与输入梯度的计算。

因此，不能简单地将整个冻结分支都放在 `torch.no_grad()` 中，否则可能错误地切断需要保留的梯度传播路径。

## 9. 使用 PyTorch 手动实现 LoRA

LoRA 的实现并不复杂，本质上就是对原始线性层进行封装。

下面通过 PyTorch 实现一个简化版本。

```python
import math
import torch
import torch.nn as nn

class LoRALinear(nn.Module):

    def __init__(
        self,
        base_layer: nn.Linear,
        rank: int = 8,
        alpha: int = 16
    ):
        super().__init__()

        if rank <= 0:
            raise ValueError("rank must be positive")

        self.base_layer = base_layer
        self.rank = rank
        self.scaling = alpha / rank

        # 冻结原始线性层
        self.base_layer.requires_grad_(False)

        in_features = base_layer.in_features
        out_features = base_layer.out_features

        factory_kwargs = {
            "device": base_layer.weight.device,
            "dtype": base_layer.weight.dtype
        }

        # LoRA 降维矩阵
        self.lora_A = nn.Linear(
            in_features,
            rank,
            bias=False,
            **factory_kwargs
        )

        # LoRA 升维矩阵
        self.lora_B = nn.Linear(
            rank,
            out_features,
            bias=False,
            **factory_kwargs
        )

        # 初始化 A 和 B
        nn.init.kaiming_uniform_(
            self.lora_A.weight,
            a=math.sqrt(5)
        )

        nn.init.zeros_(self.lora_B.weight)

    def forward(self, x):

        # 原始模型分支
        base_output = self.base_layer(x)

        # LoRA 增量分支
        lora_output = self.lora_B(
            self.lora_A(x)
        )

        return (
            base_output
            + lora_output * self.scaling
        )
```

使用方式如下：

```python
# 实际场景中，这里应加载预训练权重
q_proj = nn.Linear(
    768,
    768,
    bias=False
)

# 添加 LoRA 分支
q_proj = LoRALinear(
    base_layer=q_proj,
    rank=8,
    alpha=16
)

x = torch.randn(1, 10, 768)

output = q_proj(x)

print(output.shape)
```

输出：

```text
torch.Size([1, 10, 768])
```

可以看到，添加 LoRA 后，线性层的输入和输出维度没有发生变化。

接下来统计可训练参数：

```python
trainable_params = sum(
    p.numel()
    for p in q_proj.parameters()
    if p.requires_grad
)

total_params = sum(
    p.numel()
    for p in q_proj.parameters()
)

print("Trainable:", trainable_params)
print("Total:", total_params)
```

输出：

```text
Trainable: 12288
Total: 602112
```

需要注意的是，未合并 LoRA 的模型总参数量实际上有所增加，只是需要训练的参数量大幅减少。

### 9.1 向整个模型注入 LoRA

可以通过递归遍历模型中的子模块，自定义哪些线性层需要添加 LoRA。

```python
def inject_lora(
    model,
    target_modules,
    rank=8,
    alpha=16
):
    for name, module in list(
        model.named_children()
    ):
        if (
            isinstance(module, nn.Linear)
            and name in target_modules
        ):
            setattr(
                model,
                name,
                LoRALinear(
                    module,
                    rank=rank,
                    alpha=alpha
                )
            )
        else:
            inject_lora(
                module,
                target_modules,
                rank,
                alpha
            )

    return model
```

使用时，先冻结整个预训练模型，再注入 LoRA 分支：

```python
model.requires_grad_(False)

model = inject_lora(
    model,
    target_modules=[
        "q_proj",
        "v_proj"
    ],
    rank=8,
    alpha=16
)
```

最后，构建优化器时只传入需要训练的参数：

```python
optimizer = torch.optim.AdamW(
    filter(
        lambda p: p.requires_grad,
        model.parameters()
    ),
    lr=1e-4
)
```

这样就实现了对指定网络层的 LoRA 微调。

上述代码用于展示 LoRA 的核心实现原理，并非 MiniMind 官方仓库源码。实际工程中还需要考虑模块共享、重复注入、混合精度、权重保存等问题。

## 10. 使用 Hugging Face PEFT 实现 LoRA

在实际工程中，通常不需要手动实现 LoRA，可以直接使用 Hugging Face 提供的 PEFT 框架。

安装依赖：

```bash
pip install peft transformers
```

对于已经加载且兼容 PEFT 的因果语言模型：

```python
from peft import LoraConfig
from peft import TaskType
from peft import get_peft_model

config = LoraConfig(
    task_type=TaskType.CAUSAL_LM,
    r=8,
    lora_alpha=16,
    lora_dropout=0.05,
    target_modules=[
        "q_proj",
        "v_proj"
    ],
    bias="none"
)

model = get_peft_model(
    model,
    config
)

model.print_trainable_parameters()
```

常用配置参数如下：

| 参数 | 含义 |
|---|---|
| r | 低秩分支的中间维度 |
| lora_alpha | 增量分支的缩放参数 |
| lora_dropout | LoRA 分支的 Dropout 概率 |
| target_modules | 需要注入 LoRA 的目标模块 |
| bias | 是否额外训练 Bias |
| task_type | 模型对应的任务类型 |

如果需要对 Attention 和 FFN 中的主要线性层都进行 LoRA 微调，可以扩展 `target_modules`：

```python
target_modules = [
    "q_proj",
    "k_proj",
    "v_proj",
    "o_proj",
    "gate_proj",
    "up_proj",
    "down_proj"
]
```

本质上，LoRA 注入位置、注入范围以及 Rank 都是可以由开发人员自定义的训练策略。

## 11. LoRA 训练完成后如何推理？

LoRA 的一个重要优势是：训练完成后，可以将新增的低秩分支合并回原始权重矩阵。

训练期间：



<img src="assets/lora/math-056.svg" alt="Y=XW_0+\frac{\alpha}{r}XAB" width="173" height="35" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



根据矩阵乘法分配律：



<img src="assets/lora/math-057.svg" alt="Y=X\left(W_0+\frac{\alpha}{r}AB\right)" width="183" height="36" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



因此，可以提前计算：



<img src="assets/lora/math-058.svg" alt="W_{merged}=W_0+\frac{\alpha}{r}AB" width="190" height="35" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



推理时只需要执行：



<img src="assets/lora/math-059.svg" alt="Y=XW_{merged}" width="121" height="19" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



![LoRA 训练与合并推理](assets/lora/lora-merge.png)

在标准 LoRA 中，推理阶段关闭 Dropout 后，合并前后的计算结果在数学上等价，实际运行中可能存在浮点精度误差。

使用 PEFT 可以直接进行权重合并：

```python
merged_model = model.merge_and_unload()

merged_model.save_pretrained(
    "./merged_model"
)
```

合并后，模型恢复为原始线性层结构，不需要额外执行 LoRA 分支的矩阵乘法。

这也是为什么标准 LoRA 的 A、B 矩阵之间不能随意加入非线性激活函数。

如果加入 ReLU：



<img src="assets/lora/math-060.svg" alt="Y=XW_0+\operatorname{ReLU}(XA)B" width="217" height="20" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



就无法再通过简单的矩阵分配律，将整个增量分支合并为一个与输入无关的固定权重矩阵。

## 12. LoRA 的多任务复用

除了直接合并权重之外，还可以选择单独保存 LoRA 参数。

例如，同一个 Base Model 可以训练多个不同任务的 LoRA Adapter。

![同一个 Base Model 搭配不同 LoRA](assets/lora/lora-multitask.png)

每个 Adapter 只需要保存对应的低秩增量参数，而不需要重复保存完整的 Base Model。

对于前文中包含 958,464 个 LoRA 参数的示例，如果使用 FP16 保存纯权重：



<img src="assets/lora/math-061.svg" alt="958464\times2=1916928\ Bytes" width="238" height="18" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



约为 1.83 MiB。

实际文件还可能包含配置、元数据或其他额外训练的参数。

这种方式特别适合多任务模型服务：

- 多个任务共享同一个 Base Model。
- 每个任务维护独立的 LoRA Adapter。
- 根据业务需求动态加载或切换 Adapter。
- 减少多份完整模型带来的存储成本。

当然，Adapter 需要与其对应的基础模型及网络配置兼容，不能随意应用到任意模型上。

## 13. LoRA 与 SFT 的关系

在学习大模型训练时，经常会将 LoRA 和 SFT 放在一起讨论，但两者实际上属于不同维度的概念。

| 对比项 | SFT | LoRA |
|---|---|---|
| 全称 | Supervised Fine-Tuning | Low-Rank Adaptation |
| 关注点 | 训练目标和监督数据 | 参数更新方式 |
| 核心思想 | 通过标注数据进行监督微调 | 通过低秩增量进行参数适配 |
| 是否必须冻结原始权重 | 否 | 标准 LoRA 通常冻结 |
| 是否改变 Loss 计算方式 | 定义具体监督目标 | 本身不改变训练目标 |

SFT 可以采用全参数微调，也可以采用 LoRA 微调。

因此，LoRA 并不是 SFT 之后必须执行的另一个训练阶段，而是实现 SFT 等训练任务时可以选择的一种参数高效更新方式。

## 14. 常见误区

### 误区一：LoRA 是对原始模型进行低秩压缩

不是。

LoRA 对权重增量施加低秩约束，原始模型权重依然完整保留。

### 误区二：LoRA 只能添加到 Q、V 投影层

不是。

Q、V 只是常见的目标模块，其他 Attention 投影层、FFN 线性层也可以添加 LoRA。

### 误区三：冻结参数意味着该层不参与反向传播

不是。

冻结参数意味着不计算或更新该参数自身的梯度，但梯度仍然可以经过该层传递给其他可训练模块。

### 误区四：LoRA 减少多少训练参数，就能减少多少训练显存

不是。

模型权重、激活值、临时计算空间等仍然需要占用显存。

### 误区五：Rank 越大，模型微调效果一定越好

不是。

更大的 Rank 提供更大的增量表达空间，但也会增加训练成本，并可能带来过拟合等问题。

### 误区六：LoRA 微调后的模型一定会保留全部原始能力

不是。

虽然原始权重被冻结，但增量分支会改变模型的实际计算结果，仍然可能影响模型原有任务的表现。

## 15. 总结

从网络结构角度来看，LoRA 并没有引入复杂的新型神经网络模块。

它本质上是在原始线性层旁边增加一个由降维和升维矩阵组成的可训练增量分支。

整个过程可以归纳为：

1. 加载预训练模型权重。
2. 冻结原始模型参数。
3. 选择需要进行微调的目标网络层。
4. 添加低秩增量分支。
5. 通过正常的前向传播和反向传播训练新增参数。
6. 保存 LoRA Adapter，或者将增量合并回原始权重。

其核心公式为：



<img src="assets/lora/math-062.svg" alt="\boxed{
Y=XW_0+\frac{\alpha}{r}XAB
}" width="184" height="46" style="display:inline-block;vertical-align:middle;max-width:100%;height:auto" />



LoRA 的设计巧妙之处在于，它并不试图重新训练整个权重矩阵，而是利用两个小矩阵学习一个受低秩约束的权重增量。

从工程实现角度来看，LoRA 可以被理解为一种可插拔的网络参数微调机制。

至于在哪些网络层添加 LoRA、添加多少个增量分支、每个分支采用多大的 Rank，都可以根据实际任务、训练资源和实验效果灵活决定。

## 参考资料

1. LoRA: Low-Rank Adaptation of Large Language Models  
   https://arxiv.org/abs/2106.09685

2. Microsoft LoRA  
   https://github.com/microsoft/LoRA

3. Hugging Face PEFT  
   https://github.com/huggingface/peft

4. MiniMind  
   https://github.com/jingyaogong/minimind
