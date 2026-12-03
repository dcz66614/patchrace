/*
 * exchange.c — minimal renameat2(RENAME_EXCHANGE) helper for P037 PatchRace.
 *
 * Node.js does not expose renameat2, so the commit provider needs a native
 * helper for the atomic exchange step. This program does exactly one thing:
 * atomically swap the two directory entries given on the command line.
 *
 *   exchange <pathA> <pathB>
 *
 * Exit code 0 + "EXCHANGE_OK" on success; exit code 1 + "EXCHANGE_FAIL
 * errno=<n> (<strerror>)" on failure. It never copies file contents, never
 * falls back to writeFile, and never touches any other path.
 *
 * Build (no dependencies beyond libc + kernel headers):
 *   cc -O2 -Wall -Wextra -o exchange exchange.c
 *
 * SPDX-License-Identifier: MIT
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef SYS_renameat2
# if defined(__x86_64__)
#  define SYS_renameat2 316
# elif defined(__aarch64__)
#  define SYS_renameat2 276
# else
#  error "SYS_renameat2 unknown for this architecture"
# endif
#endif

#ifndef RENAME_EXCHANGE
# define RENAME_EXCHANGE (1U << 1)
#endif

int main(int argc, char *argv[])
{
    if (argc != 3) {
        fprintf(stderr, "usage: %s <pathA> <pathB>\n", argv[0]);
        return 2;
    }
    long rc = syscall(SYS_renameat2, AT_FDCWD, argv[1],
                      AT_FDCWD, argv[2], RENAME_EXCHANGE);
    if (rc == 0) {
        printf("EXCHANGE_OK %s <-> %s\n", argv[1], argv[2]);
        return 0;
    }
    fprintf(stderr, "EXCHANGE_FAIL errno=%d (%s) %s <-> %s\n",
            errno, strerror(errno), argv[1], argv[2]);
    return 1;
}
