# The same local linux/arm64 Python image as the preparation steps; host tools run natively.
FROM python@sha256:090ba77e2958f6af52a5341f788b50b032dd4ca28377d2893dcf1ecbdfdfe203
ENV DEBIAN_FRONTEND=noninteractive \
    MACH_TELEMETRY_NO_SUBMIT=1 \
    MOZBUILD_STATE_PATH=/work/state \
    MOZ_CRASHREPORTER_DISABLE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
# build_builder.py supplies only these files and already-hashed archives.
# Install/maintainer scripts run under docker build --network=none.
COPY builder-packages.lock.json install_builder_packages.py /opt/beside-build/
COPY packages/ /opt/beside-build/packages/
RUN python /opt/beside-build/install_builder_packages.py
WORKDIR /work
