# Deterministic replay image for CapsuleCI
FROM node:20.11.1

# IMPORTANT: do NOT set NODE_ENV=production for the replay image,
# because we need devDependencies (e.g., jest) to run test commands.
ENV NODE_ENV=development

WORKDIR /app

# Install OS deps first (helps native modules, fails fast, improves caching)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    unzip \
    python3 \
    python3-pip \
    python3-venv \
  && rm -rf /var/lib/apt/lists/*

# Install pytest globally (--break-system-packages required for Debian 12+)
RUN pip3 install --no-cache-dir --break-system-packages pytest

# Install AWS CLI v2
RUN curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip" \
  && unzip -q awscliv2.zip \
  && ./aws/install \
  && rm -rf aws awscliv2.zip

# ✅ FIX: create /workspace for replay-entrypoint.sh and make it writable by non-root user.
# The entrypoint clones into /workspace/repo and expects to mkdir /workspace. :contentReference[oaicite:1]{index=1}
RUN mkdir -p /workspace \
  && chown -R node:node /workspace

# Copy only package manifests first for better layer caching
COPY package.json package-lock.json ./

# Deterministic install of dependencies (INCLUDING devDependencies for test runners)
RUN npm ci --no-audit --no-fund

# Copy the rest of the backend (includes /replay and anything else needed)
COPY . .

# Deterministic entrypoint
COPY replay/replay-entrypoint.sh /usr/local/bin/replay-entrypoint.sh
RUN chmod +x /usr/local/bin/replay-entrypoint.sh

# Recommended: run as non-root (reduces blast radius of arbitrary FAILING_COMMAND)
USER node

ENTRYPOINT ["/usr/local/bin/replay-entrypoint.sh"]
