#include <gio/gio.h>
#include <gmodule.h>
#include <string.h>
#include <unistd.h>
typedef gpointer P;
extern P gtk_widget_get_template_child(P,GType,const char*);
extern void gtk_window_set_title(P,const char*);
extern GList *gtk_application_get_windows(P);
extern P gtk_widget_get_parent(P);
extern void gtk_box_insert_child_after(P,P,P);
extern void gtk_widget_set_visible(P,gboolean);
extern void gtk_widget_set_halign(P,int);
extern void gtk_widget_set_size_request(P,int,int);
extern P gtk_button_new_with_label(const char*);
extern const char *gs_app_get_name(P),*gs_app_get_unique_id(P),*gs_app_get_origin(P),*gs_app_get_version(P),*gs_app_get_description(P);
extern P gs_details_page_get_app(P);
extern gboolean pango_parse_markup(const char*,int,gunichar,P*,char**,gunichar*,GError**);
static guint retries;
static gboolean diagnostic;
static char *reader;
static const char *nz(const char *s){return s?s:"";}
static char *plain(const char *s){
 char *v=NULL;
 if(!s||!*s)return NULL;
 if(!pango_parse_markup(s,-1,0,NULL,&v,NULL,NULL))v=g_strdup(s);
 return v;
}
static gboolean english(const char *s){
 if(!s||!*s)return FALSE;
 int cn=0, en=0;
 for(const char *p=s;*p;p=g_utf8_next_char(p)){
  gunichar c=g_utf8_get_char(p);
  if(c>=0x4e00&&c<=0x9fff)cn++;
  if(c<128&&g_ascii_isalpha(c))en++;
 }
 return en>=3 && (cn<3 || cn*8<en);
}
static void refresh(P box,GParamSpec *ps,P button){
 g_autofree char *markup=NULL;
 g_object_get(box,"text",&markup,NULL);
 g_autofree char *text=plain(markup);
 gtk_widget_set_visible(button,english(text));
 if(diagnostic)g_printerr("MP full bytes=%zu english=%d\n",strlen(nz(text)),english(text));
}
static void sent(GObject *obj,GAsyncResult *res,P data){
 g_autofree char *keep=data;
 g_autoptr(GError) err=NULL;
 if(!g_subprocess_communicate_utf8_finish(G_SUBPROCESS(obj),res,NULL,NULL,&err))
  g_warning("MP reader pipe: %s",err->message);
}
static void clicked(P button,P page){
 P app=gs_details_page_get_app(page);if(!app)return;
 P box=gtk_widget_get_template_child(page,G_OBJECT_TYPE(page),"box_details_description");
 g_autofree char *markup=NULL;
 g_object_get(box,"text",&markup,NULL);
 /* 切换详情页时正文与应用对象可能短暂不同步，避免译文关联到错误应用。 */
 if(g_strcmp0(markup,gs_app_get_description(app)))return;
 g_autofree char *text=plain(markup);
 if(!english(text))return;
 g_autofree char *title=g_strdup(nz(gs_app_get_name(app)));
 g_autofree char *uid=g_strjoin("|",nz(gs_app_get_unique_id(app)),nz(gs_app_get_origin(app)),nz(gs_app_get_version(app)),NULL);
 g_strdelimit(title,"\037\r\n",' ');g_strdelimit(uid,"\037\r\n",' ');
 g_autofree char *body=g_strjoin("\037",title,uid,text,NULL);
 g_autoptr(GError) err=NULL;
 g_autoptr(GSubprocess) p=g_subprocess_new(G_SUBPROCESS_FLAGS_STDIN_PIPE,&err,"/usr/bin/python3","-IB",reader,NULL);
 if(!p){g_warning("MP reader: %s",err->message);return;}
 if(diagnostic)g_printerr("MP reader %s %s size=%zu\n",title,uid,strlen(text));
 g_subprocess_communicate_utf8_async(p,body,NULL,sent,body);body=NULL;
}
/* 依赖 GNOME Software 私有模板，版本变化后应重新核对控件层次。 */
static void on_window(P app,P window,P data){
 if(strcmp(G_OBJECT_TYPE_NAME(window),"GsShell")||g_object_get_data(window,"mp-ready"))return;
 P page=gtk_widget_get_template_child(window,G_OBJECT_TYPE(window),"details_page");
 if(!page||strcmp(G_OBJECT_TYPE_NAME(page),"GsDetailsPage"))return;
 P box=gtk_widget_get_template_child(page,G_OBJECT_TYPE(page),"box_details_description");
 if(!box||!g_object_class_find_property(G_OBJECT_GET_CLASS(box),"text"))return;
 P parent=gtk_widget_get_parent(box);
 if(!parent||strcmp(G_OBJECT_TYPE_NAME(parent),"GtkBox"))return;
 P button=gtk_button_new_with_label("翻译成中文");
 gtk_widget_set_halign(button,1);
 gtk_widget_set_size_request(button,-1,44);
 gtk_box_insert_child_after(parent,button,box);
 g_signal_connect_object(button,"clicked",G_CALLBACK(clicked),page,0);
 g_signal_connect_object(box,"notify::text",G_CALLBACK(refresh),button,0);
 refresh(box,NULL,button);
 gtk_window_set_title(window,"应用商店");
 g_object_set_data(window,"mp-ready",GINT_TO_POINTER(1));
 if(diagnostic)g_printerr("MP installed\n");
}
static gboolean attach(P unused){
 GApplication *app=g_application_get_default();
 if(!app||!g_application_get_is_registered(app))return ++retries<200;
 if(g_strcmp0(g_application_get_application_id(app),"org.gnome.Software")||g_application_get_is_remote(app))return G_SOURCE_REMOVE;
 g_signal_connect(app,"window-added",G_CALLBACK(on_window),NULL);
 for(GList *l=gtk_application_get_windows(app);l;l=l->next)on_window(app,l->data,NULL);
 return G_SOURCE_REMOVE;
}
G_MODULE_EXPORT void g_io_module_load(GIOModule *module){
 g_autofree char *exe=g_file_read_link("/proc/self/exe",NULL);
 if(g_strcmp0(exe,"/usr/bin/gnome-software")||reader)return;
 const char *dir=g_getenv("GIO_EXTRA_MODULES");
 if(!dir||strchr(dir,':'))return;
 g_autofree char *file=g_build_filename(dir,"libmpreader.so",NULL);
 GModule *lib=g_module_open(file,G_MODULE_BIND_LAZY|G_MODULE_BIND_LOCAL);
 if(!lib)return;
 g_module_make_resident(lib);
 reader=g_build_filename(dir,"..","reader.py",NULL);
 diagnostic=g_getenv("MP_TEST")!=NULL;
 g_unsetenv("GIO_EXTRA_MODULES");
 if(diagnostic)g_printerr("MP loaded\n");
 g_timeout_add(45,attach,NULL);
}
G_MODULE_EXPORT void g_io_module_unload(GIOModule *module){}
