---
title: 从文本到 Tensor：Tokenizer、词表与 Embedding 如何对齐
date: 2026-12-01
tags: [LLM, MiniMind, Tokenizer, Embedding, PyTorch]
author: yangwei
excerpt: 用一张小词表串起文本切分、token ID、Embedding 查表与梯度更新，区分固定映射和可训练参数。
---

语言模型接收的是 Tensor，但“文本变成 Tensor”中有两个性质不同的过程：Tokenizer 把文本编码为离散 ID，Embedding 再把 ID 映射成可训练特征。把二者合成一个模糊的“向量化”操作，很容易误解词表是否会随梯度变化。

![文本、ID与可训练向量的关系](assets/tokenizer/tokenizer-flow.png)

## 1. 词表提供编号，Tokenizer 决定切分

先构造一张教学词表，编号不代表 MiniMind 的真实词表：

| ID | 文本片段 |
|---:|---|
| 0 | 北 |
| 1 | 京 |
| 2 | 南京 |
| 3 | 大学 |

输入“南京大学”，假设 Tokenizer 的切分结果是 `[南京][大学]`，就得到整数数组 `[2,3]`。词表规定有哪些片段与编号；Tokenizer 还包含切分算法、规范化、特殊 token 等规则。它不等价于始终选最长片段。

一个 token 也不等于一个汉字或自然语言词语。一个词可能被拆成多个 token，多个字也可能合成一个 token。词表有多少项，描述的是可选基本单元的数量，不是只能表达多少个词。

如果词表没有“南”，并且也没有任何可还原它的细粒度单元，这个字符就无法无损表示。部分 tokenizer 使用未知标记，部分使用字节级编码或 byte fallback。具备完整字节覆盖时，“南”的 UTF-8 字节 `E5 8D 97` 可以由多个词表 ID 表示；这些基础字节 token 仍属于词表。不能假设所有 tokenizer 都有同一种兜底机制。

## 2. Embedding 的每一行对应一个 ID

假设每个 token 用三维特征表示，Embedding 就是一张 $4\times3$ 的可训练参数表：

$$
E=\begin{bmatrix}
0.12&-0.03&0.08\\
-0.05&0.11&0.02\\
0.07&-0.09&0.04\\
0.01&0.06&-0.10
\end{bmatrix}
$$

输入 `[2,3]`，查出第 2、3 行，就得到“南京”和“大学”的特征。**对齐不依赖模型理解“南京”这个名字，而依赖稳定的 ID：Tokenizer 总把这个片段编码成 2，Embedding 总用 2 取同一行。**

```python
embedding = torch.nn.Embedding(num_embeddings=4, embedding_dim=3)
ids = torch.tensor([[2, 3]])
features = embedding(ids)  # [1, 2, 3]
```

对 MiniMind 的一个配置，输入为 $[B,T]$，Embedding 后为 $[B,T,D]$。例如批大小 1、两个 token、隐藏维度 256，输出就是 `[1,2,256]`；不是把编号 2 直接当作某种连续语义数值。

## 3. 训练更新哪一张表

| 对象 | 存储内容 | 常规模型训练时 |
|---|---|---|
| Tokenizer 词表 | 文本片段与 ID 的对应关系 | 固定 |
| Embedding 参数表 | ID 对应的浮点特征 | 通过梯度更新 |

从头预训练时，Embedding 按初始化规则赋值，随后通过任务 Loss 学习。训练前第 2 行可能是 `[0.07,-0.09,0.04]`，训练后变成另一组数值，但“南京→2”通常仍不变。

问题位置不直接计算 SFT Loss，也不代表问题中的 token 向量被冻结。它们参与回答的上下文计算，梯度仍可能沿这条路径传播。另一方面，输入查表中未使用的行没有这条输入路径的梯度，但若输入 Embedding 与输出词表投影共享权重，其他行也可能从输出 softmax 路径获得梯度，不能简单理解为“每步只更新输入里出现过的行”。

## 4. 为什么不能直接互换两个模型的 Tokenizer

如果两套 tokenizer 的 token ID 含义不同，直接交换 tokenizer、却不调整模型参数，就会同时破坏输入和输出的对应关系。下面再构造一组独立的教学词表，编号不是任何厂商的实际配置：

| ID | Tokenizer A | Tokenizer B |
|---:|---|---|
| 100 | 北京 | 苹果 |
| 200 | 大学 | 下雨 |

模型 A 训练时，第 100 行输入特征一直与“北京”相连。换用 Tokenizer B 后，输入“苹果”被编码为 100，模型 A 却取出原来为“北京”学习的那一行。输入 Tensor 的 shape 即使完全正确，含义也已经错位。

输出同样依赖这套约定。模型 A 在词表维度上输出 ID 200，原本对应“大学”；如果交给 Tokenizer B 解码，显示的却是“下雨”。因此 tokenizer 同时连接着模型的输入 Embedding 和输出词表投影、解码，不能只看输入是否还能生成整数数组。

另外，新 tokenizer 可能产生超出 Embedding 行数的 ID，导致越界；起止标记、角色标记或对话模板改变，也会破坏训练时约定的消息边界。跨厂商、跨模型版本，都不能假设 token ID 含义和模板天然兼容。

**使用权重时应加载其配套 tokenizer。** 更换不是绝对不可能：如果只是完全等价词表的 ID 置换，可以同步重排输入行、输出行与特殊标记配置；如果连切分单元都改变，就通常需要更复杂的参数适配和继续训练。只替换 tokenizer 文件，不会自动迁移模型已经学到的参数含义。

## 5. MiniMind 如何创建这两个对象

初始化工具分别加载已有 Tokenizer、按配置创建模型，再按参数决定是否加载已有权重。`AutoTokenizer.from_pretrained` 在这里加载的是分词器文件，并不意味着语言模型也加载了预训练权重。

```python
# 教学示意：Tokenizer 已有，语言模型可以仍从随机权重开始。
tokenizer = AutoTokenizer.from_pretrained(tokenizer_directory)
model = MiniMindForCausalLM(config)
```

本次实验复用项目提供的 6,400 项词表，创建 256 维、4 层 Dense 模型。词表大小同时决定 Embedding 行数和输出词表分数的数量；模型配置必须覆盖所有可能的 token ID。训练后如果随意重新编号或更换 tokenizer，同一个 ID 就可能取到为另一个片段学习的参数。扩词表可以作为专门的工程操作，但需要相应调整模型并继续训练。

从目标检测的角度看，Tokenizer 更接近确定输入编码规则，Embedding 则已经是网络中可学习的特征层。二者连接于整数 ID，随后才进入 Transformer 的连续特征计算。

## 参考与实现

本篇对应 [MiniMind 初始化工具](https://github.com/jingyaogong/minimind/blob/96de8920ad12d888fb5c1c8ab4a42065f4c2ed98/trainer/trainer_utils.py) 与 [模型定义](https://github.com/jingyaogong/minimind/blob/96de8920ad12d888fb5c1c8ab4a42065f4c2ed98/model/model_minimind.py)。示例四项词表仅用于解释；6,400 项、256 维等为本次本机实验配置，不能推广为所有版本的固定值。
