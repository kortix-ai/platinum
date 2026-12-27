"""Build-time check of the image, where there is no GPU: PyTorch loads, is a CUDA
build, and needs no newer CUDA than the installed driver speaks."""
import ctypes

import torch
import torchvision

assert torch.backends.cuda.is_built() and torch.version.cuda, "this PyTorch has no CUDA"
major, minor = map(int, torch.version.cuda.split("."))

version = ctypes.c_int()
rc = ctypes.CDLL("libcuda.so.1").cuDriverGetVersion(ctypes.byref(version))
assert rc == 0, f"cuDriverGetVersion returned {rc}"
driver = (version.value // 1000, version.value % 1000 // 10)
assert driver >= (major, minor), f"PyTorch needs CUDA {major}.{minor}, the driver speaks {driver[0]}.{driver[1]}"

# torchvision's compiled ops are built for one PyTorch: a mismatch only shows on a call.
boxes = torch.tensor([[0.0, 0.0, 10.0, 10.0], [1.0, 1.0, 10.0, 10.0], [20.0, 20.0, 30.0, 30.0]])
assert torchvision.ops.nms(boxes, torch.tensor([0.9, 0.8, 0.7]), 0.5).tolist() == [0, 2]

print(f"torch {torch.__version__}, torchvision {torchvision.__version__}: "
      f"CUDA {torch.version.cuda}, driver up to CUDA {driver[0]}.{driver[1]}")
