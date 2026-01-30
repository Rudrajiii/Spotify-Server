const testAdminLimits = async () => {
  for (let i = 1; i <= 60; i++) {
    const response = await fetch('http://localhost:5000/admin/life-updates', {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VybmFtZSI6InZpY2t5Iiwicm9sZSI6IkFETUlOIiwiaWF0IjoxNzU5NjM5MjYwLCJleHAiOjE3NTk2Mzk0NDB9.cOaEIt8V_DrI3h3rvyFji8Kk2AAhDixo5QzshtDpD8A'
      }
    });
    console.log(`Request ${i}: ${response.status}`);
    
    if (response.status === 429) {
      const rateLimitInfo = {
        'X-RateLimit-Limit': response.headers.get('X-RateLimit-Limit'),
        'X-RateLimit-Remaining': response.headers.get('X-RateLimit-Remaining'),
        'X-RateLimit-Reset': response.headers.get('X-RateLimit-Reset')
      };
      console.log('Rate limited:', rateLimitInfo);
      break;
    }
  }
};

testAdminLimits();  