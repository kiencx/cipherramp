# A stand-in for the rented machine: Ubuntu 24.04 with systemd, sshd, and the user `ubuntu` with sudo.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq systemd systemd-sysv dbus openssh-server sudo cloud-guest-utils iproute2 lsb-release rsyslog >/dev/null \
 && (getent passwd ubuntu || useradd -m -s /bin/bash ubuntu) && echo 'ubuntu ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-cloud && systemctl enable ssh
RUN install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
# These would change the kernel that this container shares with others.
RUN systemctl mask systemd-binfmt.service proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount systemd-sysctl.service systemd-modules-load.service
STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
