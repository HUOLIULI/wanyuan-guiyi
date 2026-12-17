/**
 * drpy2 示例源：传统 rule 对象 + CSS 抽取规则（`;` 分段，`&&` 取属性）。
 * 一级：列表（标题、封面、备注、详情地址）；二级：详情（标题、封面、简介、播放地址）。
 */
var rule = {
  title: '示例·drpy2 源',
  host: '__BASE__',
  url: '/dr2/list/fyclass/fypage.html',
  searchUrl: '/dr2/search/**/fypage.html',
  class_name: '电影&剧集',
  class_url: '1&2',
  一级: 'div.item;a&&Text;img&&data-src;.remark&&Text;a&&href',
  二级: '*;h1&&Text;.pic&&src;.desc&&Text;;;;;;;;.play&&href'
};
