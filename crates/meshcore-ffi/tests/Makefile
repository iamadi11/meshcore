# Build the Rust static library and run the C ABI test. Usage: make -C crates/meshcore-ffi/tests
ROOT    := $(abspath ../../..)
# Follow cargo: honour CARGO_TARGET_DIR so a stale library is never linked.
CARGO_TARGET_DIR ?= $(ROOT)/target
TARGET  ?= $(CARGO_TARGET_DIR)/debug
CC      ?= cc
UNAME   := $(shell uname -s)
ifeq ($(UNAME),Darwin)
LIBS := -framework CoreFoundation -framework Security -lpthread -ldl -lm
else
LIBS := -lpthread -ldl -lm
endif

.PHONY: all test clean
all: test

$(TARGET)/libmeshcore_ffi.a: FORCE
	cd $(ROOT) && cargo build -p meshcore-ffi

$(TARGET)/ffi_test: ffi_test.c ../include/meshcore.h $(TARGET)/libmeshcore_ffi.a
	$(CC) -std=c11 -Wall -Wextra -Werror -D_POSIX_C_SOURCE=200809L -I../include ffi_test.c $(TARGET)/libmeshcore_ffi.a $(LIBS) -o $@

test: $(TARGET)/ffi_test
	$(TARGET)/ffi_test

clean:
	rm -f $(TARGET)/ffi_test

FORCE:
