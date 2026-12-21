FROM public.ecr.aws/ubuntu/ubuntu:24.04@sha256:f4da486bc9b357039b00eb68d03fdbda5570525a5c14f56907d75fd5aa204f8f
LABEL org.mybrowser.role="linux-build-env"
ARG DEBIAN_FRONTEND=noninteractive
RUN printf 'Acquire::Retries "3";\nAcquire::http::Timeout "45";\n' > /etc/apt/apt.conf.d/80mybrowser && \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates curl file git lsb-release python3 python3-venv sudo xz-utils
# The script matches Git blob bbebda88d2209c8ed92a34738da116d5e936215a in the pinned src tree.
RUN curl -fsSL --retry 3 --max-time 90 'https://chromium.googlesource.com/chromium/src/+/98a2592026af8d673b9fa83b626ac68bdf4ae78a/build/install-build-deps.py?format=TEXT' -o /tmp/deps.b64 && \
    base64 -d /tmp/deps.b64 > /tmp/install-build-deps.py && \
    echo 'f1fc63fcf13e5bef1daccd25ce17927d5a1ed9c7186d0a5d2283910cdc91a02b  /tmp/install-build-deps.py' | sha256sum -c - && \
    python3 /tmp/install-build-deps.py --no-prompt --no-syms --no-android --no-arm --no-chromeos-fonts --no-nacl && \
    apt-get clean && rm -rf /var/lib/apt/lists/*
USER 1000:1000
WORKDIR /work
ENV HOME=/work/home DEPOT_TOOLS_UPDATE=0 PATH=/work/depot_tools:$PATH
