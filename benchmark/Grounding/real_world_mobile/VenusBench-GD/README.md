# VenusBench-GD mobile

来源：https://huggingface.co/datasets/inclusionAI/VenusBench-GD（MIT）。

`instruction/` 中六个 JSON 只保留上游 `img_filename` 以 `mobile/` 开头的条目；`meta.json` 仅保留六类任务引用的 mobile 图片条目；未被这些任务引用的 293 张 mobile 图片及对应元数据已删除。相对路径 `img_filename` 以 `images/` 为根，例如 `mobile/excel/...` 对应 `images/mobile/excel/...`。图片未经缩放或转换。
