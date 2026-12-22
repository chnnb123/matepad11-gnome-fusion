ENTRY(enter)
original = 0x182f0;
getenv_stock = 0x88950;
compare = 0xb71bc;
get_video = 0x44500;
private_video = 0x4270c;
mark = 0x694f0;
sync_fb = 0x6968c;
copy_bytes = 0xb749c;
checksum = 0xb5338;
SECTIONS {
 . = 0xbf0a0;
 .text : { *(.text.enter) *(.text*) *(.rodata*) }
 /DISCARD/ : { *(.comment*) *(.note*) *(.eh_frame*) }
 ASSERT(. <= 0xc0000, "text overflow")
}
