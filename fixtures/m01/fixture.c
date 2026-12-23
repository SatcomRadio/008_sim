#include <stdint.h>

#ifndef INITIAL_WORD
#define INITIAL_WORD 0xf0
#endif

#define RESULT (*(volatile uint32_t *)UINT32_C(0x00010000))

__attribute__((noreturn)) void _start(void)
{
    RESULT = INITIAL_WORD;
    RESULT = RESULT + UINT32_C(21);
    for (;;) {
    }
}
