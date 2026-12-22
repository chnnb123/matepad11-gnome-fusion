/* Snowpath 0.8.8, DBY-W09, offline evaluation only. No device I/O. */
typedef unsigned int u32;
typedef unsigned long u64;
struct video {
  unsigned short w,h;
  u32 reserved, depth, format;
  u64 unused[2];
  u32 *fb;
  u64 other;
  u32 *physical;
  u32 damage[4], pitch;
};
_Static_assert(__builtin_offsetof(struct video,pitch)==0x48, "layout");
extern char *getenv_stock(const char *);
extern int compare(const char *,const char *);
extern int get_video(int,void **);
extern struct video *private_video(void *);
extern u32 checksum(u32,const void *,u32,u32);
extern void mark(void*,int,int,int,int);
extern int sync_fb(void *,int);
extern void *copy_bytes(void *,const void *,u64);
static int match(const char *key,const char *value) {
  char *v=getenv_stock(key);
  return v && !compare(v,value);
}
static __attribute__((noinline)) void blit(u32 *fb,const u32 *src,unsigned x,
                      unsigned y,unsigned w,unsigned h) {
  fb+=2560*y+x;
  for(unsigned r=0;r<h;r++,fb+=2560,src+=w)
    copy_bytes(fb,src,w*4);
}
int draw(const u32 *menu,int time) {
  void *dev=0;
  if(!menu || menu[3]!=6 || menu[1]>=6 || time>10) return 0;
  u32 index=menu[1];
  if(!match("filesize",ASSET_HEX) || !match("fileaddr","98000000")) return 0;
  if(get_video(0x87,&dev) || !dev) return 0;
  struct video *v=private_video(dev);
  if(!v || v->w!=2560 || v->h!=1600 || v->pitch!=10240 ||
     v->depth!=5 || v->format!=3 || (u64)v->physical!=0x9c000000UL ||
     (u64)v->fb<0x9cfa0000UL || (u64)v->fb>0x9d360000UL ||
     ((u64)v->fb & 0xfffffUL)) return 0;
  const u32 *p=(const u32 *)0x98000000UL;
  if(checksum(0,p,ASSET_LEN,65536)!=ASSET_CRC) return 0;
  u32 *fb=v->fb;
  copy_bytes(fb,p,2560*1600*4);
  p+=2560*1600;
  if(index) blit(fb,p+(index>1)*1480*576,100,520,1480,576);
  p+=2*1480*576;
  if(index>=2) blit(fb,p+(index-2)*1232*120,224,1224,1232,120);
  p+=4*1232*120;
  unsigned id=(index || time<0)?0:(unsigned)time+1;
  blit(fb,p+id*560*88,560,1104,560,88);
  mark(dev,0,0,2560,1600);
  return sync_fb(dev,1)==0;
}
