---
title: 深入理解 LoRA：从网络结构到低秩微调原理
date: 2026-11-30
tags: [LLM, LoRA, PEFT, Transformer, PyTorch, MiniMind]
author: yangwei
excerpt: 从一个线性层出发，理解 LoRA 的低秩增量、参数更新和合并推理，再对照 MiniMind 看它可以加在哪里。
---

LoRA 的核心只有一句话：**冻结预训练权重，用两个小矩阵学习一个增量。** 本文从一个线性层出发，把网络结构、参数量、训练和部署串起来；代码放在后面的可展开部分，读原理时可以先跳过。

## 1. 从一个线性层理解 LoRA

Attention 中的 Q、K、V 来自三个不同的线性投影：$Q=XW_Q$、$K=XW_K$、$V=XW_V$。其中，$X$ 是输入特征，$W_Q$ 是生成 Q 的权重矩阵，Q 是计算结果。这三者需要分清。

以 Q 投影层为例，预训练得到权重 $W_0$。全参数微调直接更新它；LoRA 则保留 $W_0$，只训练增量 $\Delta W$。这个增量用两个小矩阵表示：

$$
Y=XW_0+\frac{\alpha}{r}XAB
$$

| 符号 | 含义 | 是否训练 |
|---|---|---|
| $W_0$ | 预训练的原始权重 | 冻结 |
| $A$ | 从输入维度降到 $r$ 维 | 是 |
| $B$ | 从 $r$ 维升到输出维度 | 是 |
| $r$ | 中间维度，即 rank 参数 | 超参数 |
| $\alpha/r$ | 调节增量分支的缩放系数 | 超参数 |

本文采用输入右乘权重的记法。PyTorch 的 `Linear.weight` 按 `[out_features, in_features]` 保存，方向与这里的数学记法互为转置。

![原始分支冻结，LoRA 分支先降维再升维](assets/lora/lora-branch-wide.png)

两路输出做 **Add，不是 Concat**。原分支仍参与前向计算；A、B 之间不放非线性激活，因此训练后可以把增量合并进原权重。对于熟悉目标检测的读者，可以类比为给一个 `1×1 Conv` 增加并行的线性瓶颈分支。

## 2. 对照 MiniMind，看维度怎么变化

下面沿用学习时的一个 Dense 配置示例，不代表所有 MiniMind 版本的固定配置。

| 配置 | 数值 | 如何理解 |
|---|---:|---|
| hidden_size | 768 | 每个 token 的主干特征有 768 维 |
| num_hidden_layers | 8 | 串行堆叠 8 个 Transformer Block |
| num_attention_heads | 8 | 每层有 8 个并行的 Q 头 |
| num_key_value_heads | 4 | 4 组 K、V；每两个 Q 头共享一组 |
| head_dim | 96 | 每个头里的 token 特征维度；$8\times96=768$ |

因此，Q 投影是 `768 → 768`，一个 Block 中所有 Q 头合计的投影权重为 $768\times768=589\,824$ 个。这里不含 bias，也不是每个头各有这么多参数。不同 token 复用同一套权重，序列越长不会让这层的参数量增加。

给 Q 投影添加 rank=8 的 LoRA，假设输入包含 10 个 token：

| 路径 | 维度变化 |
|---|---|
| 输入 | `[1, 10, 768]` |
| 原始分支 | `[1, 10, 768] → [1, 10, 768]` |
| LoRA 分支 | `[1, 10, 768] → [1, 10, 8] → [1, 10, 768]` |
| 相加后的输出 | `[1, 10, 768]` |

**LoRA 不改变这一层的输入、输出维度。** 它增加的是旁边的可训练分支，主干接口保持一致。

## 3. 低秩限制了什么，能省多少参数

如果 $A\in\mathbb{R}^{d_{in}\times r}$、$B\in\mathbb{R}^{r\times d_{out}}$，乘积 AB 虽然仍是一个大矩阵，但其秩不超过 $r$：

$$
\operatorname{rank}(AB)\leq \min(\operatorname{rank}(A),\operatorname{rank}(B))\leq r
$$

例如 rank=1 时，下面两个向量可以生成一个 4×4 的增量矩阵。所有行都是第一行的倍数，只有一个独立方向：

$$
\begin{bmatrix}1\\2\\3\\4\end{bmatrix}
\begin{bmatrix}1&2&3&4\end{bmatrix}
=
\begin{bmatrix}1&2&3&4\\2&4&6&8\\3&6&9&12\\4&8&12&16\end{bmatrix}
$$

**受到低秩约束的是权重变化量，不是原始权重。** 原来的 $W_0$ 没有被压缩。LoRA 背后的经验是，预训练模型适应下游任务时，可能不需要在所有方向上调整权重；这不是对任意任务都成立的保证，rank 太小也可能限制效果。

普通线性层有 $d_{in}d_{out}$ 个权重；LoRA 新增的可训练参数为 $r(d_{in}+d_{out})$。以一个 `768 → 768` 的 Q 投影为例：

| 方式 | 可训练参数 | 相对原矩阵 |
|---|---:|---:|
| 全参数微调 | 589,824 | 100% |
| LoRA，r=4 | 6,144 | 1.04% |
| LoRA，r=8 | 12,288 | 2.08% |
| LoRA，r=16 | 24,576 | 4.17% |
| LoRA，r=32 | 49,152 | 8.33% |
| LoRA，r=64 | 98,304 | 16.67% |

rank=8 时，可训练参数约为原矩阵的 1/48。主要节省的是参数梯度、Adam 等优化器状态、部分反向计算和微调权重存储。**原模型仍要加载，激活值也需要显存，所以整体训练显存不会直接缩小 48 倍。** 未合并时，总参数量实际上略有增加。

## 4. 可以选择哪些层添加 LoRA

绿色表示可选位置，并不要求全部添加。可分别决定哪些 Block、哪些投影层使用 LoRA，以及各自采用多大的 rank。

![MiniMind Transformer Block 中可添加 LoRA 的位置](assets/lora/minimind-lora-block.png)

[查看可放大的 SVG 原图](https://raw.githubusercontent.com/yangwei2future/yangwei/aa0fec1/posts/assets/lora/minimind-lora-block.svg)

| 模块 | 作用 | 权重维度示例 |
|---|---|---|
| q_proj | 生成 Q | 768×768 |
| k_proj、v_proj | 生成 K、V | 各 768×384 |
| o_proj | 合并各头后的输出投影 | 768×768 |
| gate_proj、up_proj | SwiGLU 门控与内容分支 | 各 768×2432 |
| down_proj | FFN 输出投影 | 2432×768 |

主干 FFN 的 SiLU 属于 SwiGLU，不位于 LoRA 的 A、B 之间。在这个 8 层示例中，各选中模块统一使用 rank=8，新增参数量如下：

| 注入范围 | 8 个 Block 合计新增参数 |
|---|---:|
| 仅 q_proj | 98,304 |
| q_proj、v_proj | 172,032 |
| Attention 的全部投影 | 344,064 |
| FFN 的全部投影 | 614,400 |
| Attention + FFN | 958,464 |

这些数字仅统计 LoRA 分支，不包含额外解冻的参数。范围更广意味着更多可训练参数，是否更有效需要实验判断。即使某层 K 投影的权重不变，前面网络的 LoRA 也可能改变它的输入，使 K 的计算结果发生变化：**冻结参数，不等于冻结中间特征。**

## 5. 训练：初始化、Loss 和梯度

标准 LoRA 常将 A 随机初始化、B 初始化为零，使初始增量 $AB=0$。刚加入分支时，输出仍与原模型一致，避免随机增量立即扰动模型。

为什么不把 A、B 都设为零？忽略缩放系数，令 $G=\partial L/\partial\Delta W$，则：

$$
\frac{\partial L}{\partial A}=GB^\top,\qquad
\frac{\partial L}{\partial B}=A^\top G
$$

两者都为零时，普通梯度训练无法启动。A 随机、B 为零时，第一次反向传播中 B 就可能获得非零梯度，A 随后也能参与学习。

LoRA 没有改变语言模型的监督目标。例如回答“中国”被切成两个 token，暂不计 EOS，仍然分别计算 token 交叉熵，再取平均：

$$
L=\frac{-\ln P(\text{中})-\ln P(\text{国})}{2}
$$

一次前向之后执行 `loss.backward()` 汇总梯度，再由 `optimizer.step()` 更新 A、B。原始权重设置 `requires_grad=False`，优化器只接收需要训练的参数。

冻结权重不等于阻断梯度。对于 $Y=X(W_0+sAB)$，其中 $s=\alpha/r$，输入梯度仍然依赖冻结的 $W_0$：

$$
\frac{\partial L}{\partial X}
=\frac{\partial L}{\partial Y}(W_0+sAB)^\top
$$

因此不能简单把整个冻结分支放进 `torch.no_grad()`，否则可能切断前面可训练模块需要的梯度路径。

**SFT 和 LoRA 是两个不同维度的概念。** SFT 决定用什么指令数据、在哪些位置计算监督 Loss；LoRA 决定更新哪些参数。SFT 可以做全参数微调，也可以使用 LoRA，二者不必作为先后两个阶段。

## 6. 实现：手动包装或使用 PEFT

工程上需要做三件事：冻结原模型、给目标线性层加入 A/B、只让优化器更新可训练参数。下面的代码用于演示原理，不是 MiniMind 官方源码，也没有在这里开展真实训练。

<details>
<summary>展开：用 PyTorch 包装一个线性层</summary>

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

```python
base = nn.Linear(768, 768, bias=False)
# 实际使用前加载预训练权重。
q_proj = LoRALinear(base, rank=8, alpha=16)
x = torch.randn(1, 10, 768)
output = q_proj(x)  # [1, 10, 768]
```

此时可训练参数为 12,288 个，总参数为 602,112 个。

</details>

<details>
<summary>展开：把 LoRA 注入指定模块</summary>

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

```python
model.requires_grad_(False)
model = inject_lora(model, target_modules=["q_proj", "v_proj"])
optimizer = torch.optim.AdamW(
    (p for p in model.parameters() if p.requires_grad), lr=1e-4
)
```

实际工程还需处理重复注入、共享模块、混合精度和权重保存。

</details>

<details>
<summary>展开：使用 Hugging Face PEFT</summary>

安装 `peft`、`transformers`，加载与 PEFT 兼容的因果语言模型后配置：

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

`r` 控制中间维度，`lora_alpha` 控制缩放，`lora_dropout` 控制分支 Dropout，`target_modules` 决定注入位置，`bias` 决定是否额外训练 bias。若扩展到 FFN，可增加 `gate_proj`、`up_proj`、`down_proj` 等目标名称。

</details>

## 7. 推理：合并权重，或保留 Adapter

标准 LoRA 的两层之间没有非线性。推理时关闭 Dropout，可根据分配律合并：

$$
Y=XW_0+\frac{\alpha}{r}XAB
=X\left(W_0+\frac{\alpha}{r}AB\right)
$$

提前得到 $W_{merged}=W_0+(\alpha/r)AB$ 后，推理只需原来的一次线性投影。数学结果等价，实际计算可能存在浮点误差。

![LoRA 训练分支与权重合并后的推理](assets/lora/lora-merge.png)

PEFT 可通过 `model.merge_and_unload()` 合并，再调用 `save_pretrained()` 保存。另一种选择是单独保存 adapter，让同一个 Base Model 按需切换 Java、SQL 等不同任务的增量权重，避免重复保存整套原模型。

![同一个 Base Model 搭配不同任务的 LoRA](assets/lora/lora-multitask.png)

前面的 958,464 个参数若以 FP16 保存纯权重，约占 1.83 MiB；实际文件还包含配置和元数据。adapter 必须与其基础模型和网络配置兼容，不能随意套用到其他模型。

如果在 A、B 之间加入 ReLU，分支仍然可以训练，但通常不能再合并成与输入无关的固定权重：$XW_0+\operatorname{ReLU}(XA)B$ 一般不能写成同一个 $XW_{merged}$。这就是非线性瓶颈 Adapter 与标准可合并 LoRA 的一个关键区别。

## 8. 记住这几个边界

- **低秩的是增量，不是原模型。** LoRA 没有把 $W_0$ 压缩成两个小矩阵。
- **冻结的是参数，不是计算。** 冻结层仍参与前向，也可能参与输入梯度的传播。
- **节省训练参数，不等于同比节省全部显存。** 权重和激活仍然占用空间。
- **rank 或注入范围更大，不保证效果更好。** 需要结合任务和数据验证，也可能过拟合。
- **冻结原权重，不保证原能力完全不变。** 新分支会改变实际输出，仍需要评估。

LoRA 的完整过程就是：加载预训练权重，选择目标层，冻结原权重并加入低秩分支，通过原来的监督目标训练，最后按需要保存 adapter 或合并部署。

## 参考资料

- [LoRA 原论文](https://arxiv.org/abs/2106.09685)
- [Microsoft LoRA](https://github.com/microsoft/LoRA)
- [Hugging Face PEFT](https://github.com/huggingface/peft)
- [MiniMind](https://github.com/jingyaogong/minimind)
