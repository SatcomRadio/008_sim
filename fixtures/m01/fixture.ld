ENTRY(_start)

SECTIONS
{
    . = 0x03001000;
    .text : { KEEP(*(.text._start)) *(.text*) *(.rodata*) }
}
