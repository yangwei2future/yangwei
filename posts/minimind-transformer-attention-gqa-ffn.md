---
title: 拆开一个 Transformer Block：Attention、GQA 与 SwiGLU
date: 2026-12-03
tags: [LLM, MiniMind, Transformer, Attention, GQA]
author: yangwei
excerpt: 从特征形状出发，解释多个头如何并行、KV如何共享，以及残差、归一化和FFN如何连接。
---

已经熟悉 YOLO 或 ResNet，再看 Transformer 时，最有用的切入点是特征流：哪些操作在 token 之间交换信息，哪些操作只加工每个 token 的通道，哪些分支最后要相加。MiniMind 的 Dense 主干也是多个 Block 串行堆叠，每个 Block 内部包含 Attention 和 FFN 两个主要子层。

![一个Block的两次残差连接](assets/transformer/block-flow.png)

## 1. Q、K、V 是三个投影结果

隐藏特征为 $X\in\mathbb{R}^{B\times T\times D}$，使用三组线性权重生成 Q、K、V。以输入右乘权重的记法写成 $Q=XW_Q$、$K=XW_K$、$V=XW_V$。Q、K 用于计算位置间的匹配程度，V 提供被聚合的内容；不是把输入特征机械地分成三块。

以隐藏维度 768、8 个 Q 头、4 组 KV、每头 96 维为例，Q 投影输出 768 维，K、V 各输出 384 维。拆头后：

| 特征 | 常见计算布局 |
|---|---|
| Q | `[B,8,T,96]` |
| K、V | 各 `[B,4,T,96]` |

在本次实际训练的较小模型中，隐藏维度是 256，同样 8 个 Q 头、4 组 KV，因此 head_dim 为 32。配置例子与实际实验应分别记录。

## 2. QK 打分、屏蔽未来，再聚合 V

单个头的基本计算是：

$$
A=\operatorname{softmax}\left(\frac{QK^\top}{\sqrt{d}}+M\right),\qquad O=AV
$$

$QK^\top$ 得到 `[B,T,T]` 的打分；softmax 沿被关注的位置归一化。假设某个位置对两个历史 token 的权重是 0.25 和 0.75，其输出就是 $0.25V_1+0.75V_2$。每个位置用自己的权重聚合内容。

因果 mask $M$ 在允许的位置为 0，在不允许看到的未来位置为负无穷。它加在 softmax 之前，让被屏蔽位置的概率为 0。若先把 K 乘成零，点积只会变成 0，softmax 后通常仍有正概率，无法达到同样效果。

本机检出的 MiniMind 版本还在每头的 Q、K 上进行 RMSNorm，再应用 RoPE。这些属于注意力内部的具体设计；RoPE 的旋转原理另见系列文章，不能把位置处理误认为额外的 V 聚合。

## 3. 多头并行，GQA 共享 K、V

多个 Q 头在同一层中并行计算。不同头的输出先沿特征维拼接，再做输出投影：

$$
O_{\mathrm{attn}}=\operatorname{Concat}(O_1,\ldots,O_H)W_O
$$

`Concat` 会改变被拼接维度的大小。例如 8 个 `[B,T,96]` 拼成 `[B,T,768]`；它不是把 8 个相同 shape 的 Tensor 逐元素相加。输出投影再把拼接特征映射回主干维度。

GQA 是 Grouped-Query Attention。8 个 Q 头配 4 组 KV 时，每两个 Q 头共享一组 K、V，但各自保留自己的 Q，分别计算权重与输出。共享 KV 不意味着所有头输出一样，也不是不同 Block 共享一套 KV。相比 8 组 KV，它减少 KV 投影输出量和缓存量；效果与速度仍取决于实现和硬件。

## 4. 残差与 RMSNorm 的连接位置

MiniMind 使用 Pre-Norm 风格。简化连接为：

$$
H=X+\operatorname{Attention}(\operatorname{RMSNorm}(X))
$$

$$
Y=H+\operatorname{FFN}(\operatorname{RMSNorm}(H))
$$

残差要求两路输出 shape 一致。所有头先合并为一个 Attention 输出，再与输入相加，之后进入 FFN；不是每个头分别做一次完整的“残差→FFN”。

RMSNorm 对一个 token 的隐藏维度计算均方根并缩放，还带可学习权重：

$$
\operatorname{RMSNorm}(x)=g\odot\frac{x}{\sqrt{\frac{1}{D}\sum_{j=1}^{D}x_j^2+\epsilon}}
$$

它不保证数值落在 0～1，也不要求特征变成正态分布。它的作用是管理数值尺度，使深层网络的优化更稳定。

## 5. SwiGLU 的 gate、up、down

Attention 在不同 token 之间混合信息；FFN 主要对每个位置的通道特征进行非线性加工。SwiGLU 的两条分支和一次输出投影可以写为：

$$
\operatorname{FFN}(h)=\left[\operatorname{SiLU}(hW_{\mathrm{gate}})\odot(hW_{\mathrm{up}})\right]W_{\mathrm{down}}
$$

`gate_proj` 和 `up_proj` 都从隐藏维度投到中间维度，前者经过 SiLU，二者逐元素相乘；`down_proj` 再映射回隐藏维度。所谓“门控”是帮助理解的比喻，SiLU 的输出并不被限制在 0～1，不能当作严格的通过概率。

本次小模型使用 `256→832→256`。其 FFN 像在每个位置上共享的通道加工网络，但有乘法门控和激活，不能把三次投影直接合并为一个固定线性矩阵。相比之下，标准 LoRA 的两个增量投影之间没有非线性，因此具备合并条件。

## 参考与实现

本文结构对应 [固定提交的 MiniMind 模型代码](https://github.com/jingyaogong/minimind/blob/96de8920ad12d888fb5c1c8ab4a42065f4c2ed98/model/model_minimind.py)。GQA 的设计背景见 [GQA 论文](https://arxiv.org/abs/2305.13245)，门控 FFN 的实验背景见 [GLU Variants Improve Transformer](https://arxiv.org/abs/2002.05202)。本文解释网络计算，没有开展不同结构的受控性能比较。
